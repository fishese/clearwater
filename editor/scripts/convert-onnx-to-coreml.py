"""Convert bundled wwe.onnx and fivea.onnx (1, 3, 256, 256) to CoreML ML Programs.

Usage:
  Verify ONNX -> PyTorch parity only (runs on Windows/Linux/macOS without coremltools):
    python editor/scripts/convert-onnx-to-coreml.py --verify-torch

  Convert and compile .mlmodelc bundles for the iOS Photo Editing Extension (macOS):
    python3 editor/scripts/convert-onnx-to-coreml.py --compile --out editor/ios/App/PhotoExtension/Models
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
import onnx
from onnx import numpy_helper
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F


SCRIPT_DIR = Path(__file__).resolve().parent
EDITOR_DIR = SCRIPT_DIR.parent
MODELS_DIR = EDITOR_DIR / "public" / "models"
MANIFEST_PATH = MODELS_DIR / "manifest.json"
DEFAULT_OUT_DIR = EDITOR_DIR / "ios" / "App" / "PhotoExtension" / "Models"

MODEL_SPECS = [
    ("wwe", "WWEUIE"),
    ("fivea", "FiveAPlus"),
]

INPUT_SHAPE = (1, 3, 256, 256)

ONNX_TO_NP_DTYPE = {
    onnx.TensorProto.FLOAT: np.float32,
    onnx.TensorProto.UINT8: np.uint8,
    onnx.TensorProto.INT8: np.int8,
    onnx.TensorProto.UINT16: np.uint16,
    onnx.TensorProto.INT16: np.int16,
    onnx.TensorProto.INT32: np.int32,
    onnx.TensorProto.INT64: np.int64,
    onnx.TensorProto.BOOL: np.bool_,
    onnx.TensorProto.DOUBLE: np.float64,
    onnx.TensorProto.FLOAT16: np.float16,
}

NP_TO_TORCH_DTYPE = {
    np.dtype(np.float32): torch.float32,
    np.dtype(np.float64): torch.float64,
    np.dtype(np.float16): torch.float16,
    np.dtype(np.int64): torch.int64,
    np.dtype(np.int32): torch.int32,
    np.dtype(np.int16): torch.int16,
    np.dtype(np.int8): torch.int8,
    np.dtype(np.uint8): torch.uint8,
    np.dtype(np.bool_): torch.bool,
}

ONNX_TO_TORCH_DTYPE = {k: NP_TO_TORCH_DTYPE[np.dtype(v)] for k, v in ONNX_TO_NP_DTYPE.items() if np.dtype(v) in NP_TO_TORCH_DTYPE}


def get_attr(node: onnx.NodeProto, name: str, default: Any = None) -> Any:
    for a in node.attribute:
        if a.name != name:
            continue
        if a.type == onnx.AttributeProto.INT:
            return int(a.i)
        if a.type == onnx.AttributeProto.FLOAT:
            return float(a.f)
        if a.type == onnx.AttributeProto.STRING:
            return a.s.decode("utf-8")
        if a.type == onnx.AttributeProto.INTS:
            return [int(v) for v in a.ints]
        if a.type == onnx.AttributeProto.FLOATS:
            return [float(v) for v in a.floats]
        if a.type == onnx.AttributeProto.TENSOR:
            return numpy_helper.to_array(a.t)
        raise NotImplementedError(f"Unsupported attribute type {a.type} for {node.op_type}.{name}")
    return default


def verify_manifest_model(model_id: str) -> Path:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    if model_id not in manifest:
        raise RuntimeError(f"Model {model_id!r} missing from {MANIFEST_PATH}")
    meta = manifest[model_id]
    path = MODELS_DIR / f"{model_id}.onnx"
    if not path.is_file():
        raise RuntimeError(f"Missing model file: {path}")
    data = path.read_bytes()
    if len(data) != meta["bytes"]:
        raise RuntimeError(f"{model_id}.onnx byte length {len(data)} != manifest {meta['bytes']}")
    digest = hashlib.sha256(data).hexdigest()
    if digest != meta["sha256"]:
        raise RuntimeError(f"{model_id}.onnx sha256 {digest} != manifest {meta['sha256']}")
    return path


def _np_slice(arr: np.ndarray, starts: np.ndarray, ends: np.ndarray, axes: np.ndarray | None, steps: np.ndarray | None) -> np.ndarray:
    ndim = arr.ndim
    if axes is None:
        axes = np.arange(len(starts), dtype=np.int64)
    if steps is None:
        steps = np.ones(len(starts), dtype=np.int64)
    slices = [slice(None)] * ndim
    for s, e, a, st in zip(starts.tolist(), ends.tolist(), axes.tolist(), steps.tolist()):
        axis = a if a >= 0 else a + ndim
        slices[axis] = slice(int(s), int(e), int(st))
    return arr[tuple(slices)]


def _np_dequantize_linear(x: np.ndarray, scale: np.ndarray, zp: np.ndarray | None, axis: int) -> np.ndarray:
    xf = x.astype(np.float32)
    zpf = zp.astype(np.float32) if zp is not None else np.float32(0.0)
    sc = scale.astype(np.float32)
    if sc.ndim == 1 and x.ndim > 1:
        shape = [1] * x.ndim
        ax = axis if axis >= 0 else axis + x.ndim
        shape[ax] = sc.shape[0]
        sc = sc.reshape(shape)
        if zpf.ndim == 1:
            zpf = zpf.reshape(shape)
    return (xf - zpf) * sc


def _try_fold_node(node: onnx.NodeProto, consts: dict[str, np.ndarray]) -> list[np.ndarray] | None:
    """Evaluate a node on NumPy constants/shape metadata. Returns None if not foldable."""
    op = node.op_type
    ins = [consts[name] if name else None for name in node.input]

    if op == "Constant":
        return [get_attr(node, "value")]
    if op == "DequantizeLinear":
        axis = get_attr(node, "axis", 1)
        return [_np_dequantize_linear(ins[0], ins[1], ins[2] if len(ins) > 2 else None, axis)]
    if op == "Shape":
        return [np.array(ins[0].shape, dtype=np.int64)]
    if op == "Gather":
        axis = get_attr(node, "axis", 0)
        return [np.take(ins[0], ins[1], axis=axis)]
    if op == "Unsqueeze":
        axes = get_attr(node, "axes")
        if axes is None and len(ins) > 1:
            axes = ins[1].tolist()
        arr = ins[0]
        for ax in sorted(axes):
            arr = np.expand_dims(arr, axis=ax)
        return [arr]
    if op == "Squeeze":
        axes = get_attr(node, "axes")
        if axes is None and len(ins) > 1:
            axes = tuple(ins[1].tolist())
        return [np.squeeze(ins[0], axis=tuple(axes) if axes is not None else None)]
    if op == "Concat":
        axis = get_attr(node, "axis", 0)
        return [np.concatenate(ins, axis=axis)]
    if op == "Reshape":
        return [np.reshape(ins[0], tuple(int(v) for v in ins[1].tolist()))]
    if op == "Transpose":
        perm = get_attr(node, "perm")
        return [np.transpose(ins[0], tuple(perm) if perm is not None else None)]
    if op == "Slice":
        starts, ends = ins[1], ins[2]
        axes = ins[3] if len(ins) > 3 else None
        steps = ins[4] if len(ins) > 4 else None
        return [_np_slice(ins[0], starts, ends, axes, steps)]
    if op == "Cast":
        to = get_attr(node, "to")
        return [ins[0].astype(ONNX_TO_NP_DTYPE[to])]
    if op == "Range":
        start, limit, delta = ins[0].item(), ins[1].item(), ins[2].item()
        return [np.arange(start, limit, delta, dtype=ins[0].dtype)]
    if op == "Einsum":
        eq = get_attr(node, "equation")
        return [np.einsum(eq, *ins)]
    if op == "ConstantOfShape":
        val = get_attr(node, "value")
        fill = val.reshape(-1)[0] if val is not None else np.float32(0.0)
        shape = tuple(int(v) for v in ins[0].tolist())
        return [np.full(shape, fill, dtype=fill.dtype)]
    if op == "Add":
        return [ins[0] + ins[1]]
    if op == "Sub":
        return [ins[0] - ins[1]]
    if op == "Mul":
        return [ins[0] * ins[1]]
    if op == "Div":
        a, b = ins[0], ins[1]
        if np.issubdtype(a.dtype, np.integer) and np.issubdtype(b.dtype, np.integer):
            return [np.trunc(a / b).astype(a.dtype)]
        return [a / b]
    if op == "Mod":
        fmod = get_attr(node, "fmod", 0)
        if fmod:
            return [np.fmod(ins[0], ins[1])]
        return [np.mod(ins[0], ins[1])]
    if op == "Equal":
        return [np.equal(ins[0], ins[1])]
    if op == "Less":
        return [np.less(ins[0], ins[1])]
    if op == "And":
        return [np.logical_and(ins[0], ins[1])]
    if op == "Or":
        return [np.logical_or(ins[0], ins[1])]
    if op == "Where":
        return [np.where(ins[0], ins[1], ins[2])]
    if op == "Sin":
        return [np.sin(ins[0])]
    if op == "Cos":
        return [np.cos(ins[0])]
    if op == "Abs":
        return [np.abs(ins[0])]
    if op == "Sqrt":
        return [np.sqrt(ins[0])]
    if op == "Log":
        return [np.log(ins[0])]
    if op == "Exp":
        return [np.exp(ins[0])]
    if op == "Pow":
        return [np.power(ins[0], ins[1])]
    if op == "Clip":
        mn = ins[1] if len(ins) > 1 else None
        mx = ins[2] if len(ins) > 2 else None
        return [np.clip(ins[0], mn, mx)]
    if op == "Identity":
        return [ins[0]]
    return None


def _torch_slice(x: torch.Tensor, starts: np.ndarray, ends: np.ndarray, axes: np.ndarray | None, steps: np.ndarray | None) -> torch.Tensor:
    ndim = x.ndim
    if axes is None:
        axes = np.arange(len(starts), dtype=np.int64)
    if steps is None:
        steps = np.ones(len(starts), dtype=np.int64)
    # Build explicit slices with positive step (CoreML friendly) or fallback flip for negative step.
    out = x
    for s, e, a, st in zip(starts.tolist(), ends.tolist(), axes.tolist(), steps.tolist()):
        axis = a if a >= 0 else a + ndim
        dim_len = out.shape[axis]
        step = int(st)
        if step == 1:
            start = max(0, min(dim_len, s if s >= 0 else dim_len + s))
            end = max(0, min(dim_len, e if e >= 0 else dim_len + e))
            idx = [slice(None)] * ndim
            idx[axis] = slice(start, end)
            out = out[tuple(idx)]
        else:
            indices = torch.arange(*slice(int(s), int(e), step).indices(dim_len), dtype=torch.long)
            out = torch.index_select(out, axis, indices)
    return out


class StaticONNXModule(nn.Module):
    """Static-shape PyTorch module lowered from a validated ONNX graph."""

    def __init__(self, model_path: Path, input_shape: tuple[int, ...] = INPUT_SHAPE):
        super().__init__()
        graph = onnx.load(str(model_path)).graph
        self.input_name = graph.input[0].name
        self.output_name = graph.output[0].name
        self.input_shape = input_shape

        consts: dict[str, np.ndarray] = {}
        for init in graph.initializer:
            consts[init.name] = numpy_helper.to_array(init)

        # Track shapes of dynamic tensors strictly for folding Shape(dynamic) nodes.
        shape_only_env: dict[str, tuple[int, ...]] = {self.input_name: input_shape}

        runtime_nodes: list[onnx.NodeProto] = []
        for node in graph.node:
            # Handle Shape on known static dynamic tensors by emitting a constant.
            if node.op_type == "Shape" and node.input[0] not in consts and node.input[0] in shape_only_env:
                consts[node.output[0]] = np.array(shape_only_env[node.input[0]], dtype=np.int64)
                continue

            all_const = all((not name) or (name in consts) for name in node.input)
            if all_const:
                folded = _try_fold_node(node, consts)
                if folded is not None:
                    for out_name, arr in zip(node.output, folded):
                        consts[out_name] = arr
                    continue
                raise NotImplementedError(f"Constant-fold unsupported for op {node.op_type} ({node.name})")

            runtime_nodes.append(node)
            # Propagate known shapes through simple runtime nodes needed for downstream Shape().
            self._propagate_static_shape(node, consts, shape_only_env)

        self.runtime_nodes = runtime_nodes
        self.const_arrays = consts
        self.tensor_to_buf: dict[str, str] = {}
        self.buf_to_is_param = False

        # Register only constants actually consumed by runtime nodes as buffers (or plain python for metadata).
        used_inputs: set[str] = set()
        for node in runtime_nodes:
            for name in node.input:
                if name:
                    used_inputs.add(name)

        self._meta_consts: dict[str, np.ndarray] = {}
        buf_index = 0
        for name in sorted(used_inputs):
            if name in consts:
                arr = consts[name]
                self._meta_consts[name] = arr
                buf_name = f"buf_{buf_index}"
                buf_index += 1
                t_dtype = NP_TO_TORCH_DTYPE[np.dtype(arr.dtype)]
                self.register_buffer(buf_name, torch.tensor(arr.copy(), dtype=t_dtype))
                self.tensor_to_buf[name] = buf_name

        # Build explicit Conv2d / InstanceNorm2d submodules so CoreML sees clean native layers.
        self.conv_modules = nn.ModuleDict()
        self.inst_modules = nn.ModuleDict()
        for idx, node in enumerate(runtime_nodes):
            if node.op_type == "Conv":
                w = consts[node.input[1]].astype(np.float32)
                b = consts[node.input[2]].astype(np.float32) if len(node.input) > 2 and node.input[2] else None
                out_ch, in_per_group, kh, kw = w.shape
                group = get_attr(node, "group", 1)
                strides = get_attr(node, "strides", [1, 1])
                dilations = get_attr(node, "dilations", [1, 1])
                pads = get_attr(node, "pads", [0, 0, 0, 0])
                if pads[0] == pads[2] and pads[1] == pads[3]:
                    padding = (pads[0], pads[1])
                    extra_pad = None
                else:
                    padding = (0, 0)
                    extra_pad = (pads[1], pads[3], pads[0], pads[2])
                conv = nn.Conv2d(
                    in_channels=in_per_group * group,
                    out_channels=out_ch,
                    kernel_size=(kh, kw),
                    stride=(strides[0], strides[1]),
                    padding=padding,
                    dilation=(dilations[0], dilations[1]),
                    groups=group,
                    bias=b is not None,
                )
                with torch.no_grad():
                    conv.weight.copy_(torch.from_numpy(w))
                    if b is not None:
                        conv.bias.copy_(torch.from_numpy(b))
                self.conv_modules[str(idx)] = conv
                setattr(self, f"_conv_pad_{idx}", extra_pad)
            elif node.op_type == "InstanceNormalization":
                scale = consts[node.input[1]].astype(np.float32)
                bias = consts[node.input[2]].astype(np.float32)
                eps = float(get_attr(node, "epsilon", 1e-5))
                norm = nn.InstanceNorm2d(num_features=scale.shape[0], eps=eps, affine=True)
                with torch.no_grad():
                    norm.weight.copy_(torch.from_numpy(scale))
                    norm.bias.copy_(torch.from_numpy(bias))
                self.inst_modules[str(idx)] = norm

    def _propagate_static_shape(self, node: onnx.NodeProto, consts: dict[str, np.ndarray], shapes: dict[str, tuple[int, ...]]) -> None:
        op = node.op_type
        in0 = node.input[0] if node.input else ""
        if op == "Conv" and in0 in shapes and node.input[1] in consts:
            b, _, h, w = shapes[in0]
            wt = consts[node.input[1]]
            oc, _, kh, kw = wt.shape
            st = get_attr(node, "strides", [1, 1])
            dl = get_attr(node, "dilations", [1, 1])
            pd = get_attr(node, "pads", [0, 0, 0, 0])
            oh = (h + pd[0] + pd[2] - dl[0] * (kh - 1) - 1) // st[0] + 1
            ow = (w + pd[1] + pd[3] - dl[1] * (kw - 1) - 1) // st[1] + 1
            shapes[node.output[0]] = (b, oc, oh, ow)
        elif op in ("Relu", "LeakyRelu", "Sigmoid", "Tanh", "Clip", "Abs", "InstanceNormalization", "Add", "Sub", "Mul", "Div", "Pow", "Sqrt", "Log", "Exp") and in0 in shapes:
            s = shapes[in0]
            if len(node.input) > 1 and node.input[1] in shapes:
                s = tuple(np.broadcast_shapes(s, shapes[node.input[1]]))
            shapes[node.output[0]] = s
        elif op == "Pad" and in0 in shapes and node.input[1] in consts:
            p = consts[node.input[1]].tolist()
            n = len(shapes[in0])
            shapes[node.output[0]] = tuple(shapes[in0][i] + int(p[i]) + int(p[i + n]) for i in range(n))
        elif op == "Concat" and all(name in shapes for name in node.input):
            axis = get_attr(node, "axis", 0)
            base = list(shapes[node.input[0]])
            axis = axis if axis >= 0 else axis + len(base)
            base[axis] = sum(shapes[name][axis] for name in node.input)
            shapes[node.output[0]] = tuple(base)
        elif op == "Resize" and len(node.input) >= 4 and node.input[3] in consts:
            shapes[node.output[0]] = tuple(int(v) for v in consts[node.input[3]].tolist())
        elif op == "Slice" and in0 in shapes and node.input[1] in consts and node.input[2] in consts:
            s = list(shapes[in0])
            starts = consts[node.input[1]]
            ends = consts[node.input[2]]
            axes = consts[node.input[3]] if len(node.input) > 3 else np.arange(len(starts))
            steps = consts[node.input[4]] if len(node.input) > 4 else np.ones(len(starts))
            for st, en, ax, sp in zip(starts.tolist(), ends.tolist(), axes.tolist(), steps.tolist()):
                a = ax if ax >= 0 else ax + len(s)
                s[a] = len(range(*slice(int(st), int(en), int(sp)).indices(s[a])))
            shapes[node.output[0]] = tuple(s)
        elif op == "DepthToSpace" and in0 in shapes:
            b, c, h, w = shapes[in0]
            bs = get_attr(node, "blocksize")
            shapes[node.output[0]] = (b, c // (bs * bs), h * bs, w * bs)
        elif op == "Reshape" and node.input[1] in consts and in0 in shapes:
            target = list(int(v) for v in consts[node.input[1]].tolist())
            total = int(np.prod(shapes[in0]))
            known = 1
            neg = -1
            for i, d in enumerate(target):
                if d == 0:
                    target[i] = shapes[in0][i]
                    known *= target[i]
                elif d == -1:
                    neg = i
                else:
                    known *= d
            if neg >= 0:
                target[neg] = total // known
            shapes[node.output[0]] = tuple(target)
        elif op == "Transpose" and in0 in shapes:
            perm = get_attr(node, "perm")
            if perm is None:
                perm = list(reversed(range(len(shapes[in0]))))
            shapes[node.output[0]] = tuple(shapes[in0][p] for p in perm)

    def _get_tensor(self, env: dict[str, torch.Tensor], name: str) -> torch.Tensor:
        if name in env:
            return env[name]
        buf_name = self.tensor_to_buf[name]
        return getattr(self, buf_name)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        env: dict[str, torch.Tensor] = {self.input_name: x}
        skip_indices: set[int] = set()
        for idx, node in enumerate(self.runtime_nodes):
            if idx in skip_indices:
                continue
            op = node.op_type
            out_name = node.output[0]
            # CoreML ML Programs only support tensor rank <= 5. Fuse the standard
            # adaptive-pool lowering Reshape([N, C, oh, kh, ow, kw]) -> ReduceMean(axes=[3, 5], keepdims=0)
            # into a native 4D F.avg_pool2d(kernel_size=(kh, kw), stride=(kh, kw)).
            if op == "Reshape" and idx + 1 < len(self.runtime_nodes):
                nxt = self.runtime_nodes[idx + 1]
                if nxt.op_type == "ReduceMean" and nxt.input[0] == out_name:
                    inp = self._get_tensor(env, node.input[0])
                    target = [int(v) for v in self._meta_consts[node.input[1]].tolist()]
                    for i, d in enumerate(target):
                        if d == 0 and i < inp.ndim:
                            target[i] = int(inp.shape[i])
                    axes = get_attr(nxt, "axes")
                    if axes is None and len(nxt.input) > 1:
                        axes = [int(v) for v in self._meta_consts[nxt.input[1]].tolist()]
                    keepdims = bool(get_attr(nxt, "keepdims", 1))
                    if (
                        inp.ndim == 4
                        and len(target) == 6
                        and not keepdims
                        and axes == [3, 5]
                        and target[0] == int(inp.shape[0])
                        and target[1] == int(inp.shape[1])
                        and target[2] * target[3] == int(inp.shape[2])
                        and target[4] * target[5] == int(inp.shape[3])
                    ):
                        kh, kw = target[3], target[5]
                        env[nxt.output[0]] = F.avg_pool2d(inp, kernel_size=(kh, kw), stride=(kh, kw))
                        skip_indices.add(idx + 1)
                        continue
            if op == "Conv":
                inp = self._get_tensor(env, node.input[0])
                extra_pad = getattr(self, f"_conv_pad_{idx}")
                if extra_pad is not None:
                    inp = F.pad(inp, extra_pad)
                env[out_name] = self.conv_modules[str(idx)](inp)
            elif op == "InstanceNormalization":
                env[out_name] = self.inst_modules[str(idx)](self._get_tensor(env, node.input[0]))
            elif op == "Add":
                env[out_name] = self._get_tensor(env, node.input[0]) + self._get_tensor(env, node.input[1])
            elif op == "Sub":
                env[out_name] = self._get_tensor(env, node.input[0]) - self._get_tensor(env, node.input[1])
            elif op == "Mul":
                env[out_name] = self._get_tensor(env, node.input[0]) * self._get_tensor(env, node.input[1])
            elif op == "Div":
                env[out_name] = self._get_tensor(env, node.input[0]) / self._get_tensor(env, node.input[1])
            elif op == "Pow":
                env[out_name] = torch.pow(self._get_tensor(env, node.input[0]), self._get_tensor(env, node.input[1]))
            elif op == "Sqrt":
                env[out_name] = torch.sqrt(self._get_tensor(env, node.input[0]))
            elif op == "Log":
                env[out_name] = torch.log(self._get_tensor(env, node.input[0]))
            elif op == "Exp":
                env[out_name] = torch.exp(self._get_tensor(env, node.input[0]))
            elif op == "Abs":
                env[out_name] = torch.abs(self._get_tensor(env, node.input[0]))
            elif op == "Cos":
                env[out_name] = torch.cos(self._get_tensor(env, node.input[0]))
            elif op == "Sin":
                env[out_name] = torch.sin(self._get_tensor(env, node.input[0]))
            elif op == "Relu":
                env[out_name] = F.relu(self._get_tensor(env, node.input[0]))
            elif op == "LeakyRelu":
                alpha = float(get_attr(node, "alpha", 0.01))
                env[out_name] = F.leaky_relu(self._get_tensor(env, node.input[0]), negative_slope=alpha)
            elif op == "Sigmoid":
                env[out_name] = torch.sigmoid(self._get_tensor(env, node.input[0]))
            elif op == "Tanh":
                env[out_name] = torch.tanh(self._get_tensor(env, node.input[0]))
            elif op == "Clip":
                inp = self._get_tensor(env, node.input[0])
                mn = float(self._meta_consts[node.input[1]].item()) if len(node.input) > 1 and node.input[1] else None
                mx = float(self._meta_consts[node.input[2]].item()) if len(node.input) > 2 and node.input[2] else None
                env[out_name] = torch.clamp(inp, min=mn, max=mx)
            elif op == "Less":
                env[out_name] = self._get_tensor(env, node.input[0]) < self._get_tensor(env, node.input[1])
            elif op == "Cast":
                to = get_attr(node, "to")
                env[out_name] = self._get_tensor(env, node.input[0]).to(ONNX_TO_TORCH_DTYPE[to])
            elif op == "ReduceMean":
                inp = self._get_tensor(env, node.input[0])
                axes = get_attr(node, "axes")
                if axes is None and len(node.input) > 1:
                    axes = [int(v) for v in self._meta_consts[node.input[1]].tolist()]
                keepdims = bool(get_attr(node, "keepdims", 1))
                env[out_name] = torch.mean(inp, dim=tuple(axes), keepdim=keepdims)
            elif op == "ReduceMin":
                inp = self._get_tensor(env, node.input[0])
                axes = get_attr(node, "axes")
                keepdims = bool(get_attr(node, "keepdims", 1))
                out = inp
                for ax in sorted([a if a >= 0 else a + inp.ndim for a in axes], reverse=True):
                    out = torch.min(out, dim=ax, keepdim=keepdims).values
                env[out_name] = out
            elif op == "ReduceMax":
                inp = self._get_tensor(env, node.input[0])
                axes = get_attr(node, "axes")
                keepdims = bool(get_attr(node, "keepdims", 1))
                out = inp
                for ax in sorted([a if a >= 0 else a + inp.ndim for a in axes], reverse=True):
                    out = torch.max(out, dim=ax, keepdim=keepdims).values
                env[out_name] = out
            elif op == "Concat":
                axis = get_attr(node, "axis", 0)
                env[out_name] = torch.cat([self._get_tensor(env, n) for n in node.input], dim=axis)
            elif op == "Slice":
                inp = self._get_tensor(env, node.input[0])
                starts = self._meta_consts[node.input[1]]
                ends = self._meta_consts[node.input[2]]
                axes = self._meta_consts[node.input[3]] if len(node.input) > 3 and node.input[3] else None
                steps = self._meta_consts[node.input[4]] if len(node.input) > 4 and node.input[4] else None
                env[out_name] = _torch_slice(inp, starts, ends, axes, steps)
            elif op == "Pad":
                inp = self._get_tensor(env, node.input[0])
                mode = get_attr(node, "mode", "constant")
                pads = [int(v) for v in self._meta_consts[node.input[1]].tolist()]
                n = inp.ndim
                if n != 4:
                    raise NotImplementedError(f"Pad only implemented for 4D tensors, got {n}D")
                torch_pad = (pads[3], pads[7], pads[2], pads[6])
                if mode == "reflect":
                    env[out_name] = F.pad(inp, torch_pad, mode="reflect")
                elif mode == "edge":
                    env[out_name] = F.pad(inp, torch_pad, mode="replicate")
                elif mode == "constant":
                    val = float(self._meta_consts[node.input[2]].item()) if len(node.input) > 2 and node.input[2] else 0.0
                    env[out_name] = F.pad(inp, torch_pad, mode="constant", value=val)
                else:
                    raise NotImplementedError(f"Unsupported Pad mode: {mode}")
            elif op == "Resize":
                inp = self._get_tensor(env, node.input[0])
                mode = get_attr(node, "mode", "nearest")
                coord_mode = get_attr(node, "coordinate_transformation_mode", "half_pixel")
                sizes = [int(v) for v in self._meta_consts[node.input[3]].tolist()]
                target_hw = (sizes[2], sizes[3])
                if mode == "linear":
                    align = coord_mode == "align_corners"
                    env[out_name] = F.interpolate(inp, size=target_hw, mode="bilinear", align_corners=align)
                elif mode == "nearest":
                    env[out_name] = F.interpolate(inp, size=target_hw, mode="nearest")
                else:
                    raise NotImplementedError(f"Unsupported Resize mode: {mode}")
            elif op == "DepthToSpace":
                inp = self._get_tensor(env, node.input[0])
                bs = int(get_attr(node, "blocksize"))
                mode = get_attr(node, "mode", "DCR")
                if mode == "CRD":
                    b, c, h, w = inp.shape
                    x_r = inp.reshape(b, c // (bs * bs), bs, bs, h, w)
                    x_p = x_r.permute(0, 1, 4, 2, 5, 3).contiguous()
                    env[out_name] = x_p.reshape(b, c // (bs * bs), h * bs, w * bs)
                else:
                    env[out_name] = F.pixel_shuffle(inp, bs)
            elif op == "Reshape":
                inp = self._get_tensor(env, node.input[0])
                target = [int(v) for v in self._meta_consts[node.input[1]].tolist()]
                for i, d in enumerate(target):
                    if d == 0:
                        target[i] = int(inp.shape[i])
                env[out_name] = torch.reshape(inp, target)
            elif op == "Transpose":
                inp = self._get_tensor(env, node.input[0])
                perm = get_attr(node, "perm")
                env[out_name] = inp.permute(*perm) if perm is not None else inp.permute(*reversed(range(inp.ndim)))
            elif op == "MatMul":
                env[out_name] = torch.matmul(self._get_tensor(env, node.input[0]), self._get_tensor(env, node.input[1]))
            elif op == "Identity":
                env[out_name] = self._get_tensor(env, node.input[0])
            else:
                raise NotImplementedError(f"Unsupported runtime ONNX op: {op} ({node.name})")
        return env[self.output_name]


def parity_samples() -> list[tuple[str, np.ndarray]]:
    x = np.arange(256, dtype=np.float32).reshape(1, 1, 1, 256)
    x = np.broadcast_to(x, (1, 1, 256, 256))
    y = np.arange(256, dtype=np.float32).reshape(1, 1, 256, 1)
    y = np.broadcast_to(y, (1, 1, 256, 256))
    ramp = np.concatenate([x, y, np.floor((x + y) / 2.0)], axis=1).astype(np.float32) / 255.0

    blocks = np.zeros((1, 3, 256, 256), dtype=np.float32)
    blocks[:, 0, :, :128] = 1.0
    blocks[:, 1, :128, 128:] = 1.0
    blocks[:, 2, 128:, 128:] = 1.0

    rng = np.random.default_rng(42)
    rand = rng.random((1, 3, 256, 256), dtype=np.float32)
    return [("ramp", ramp), ("blocks", blocks), ("random", rand)]


def verify_torch_parity(model_id: str, onnx_path: Path, module: StaticONNXModule) -> tuple[float, list[tuple[str, np.ndarray, np.ndarray]]]:
    module.eval()
    session = ort.InferenceSession(str(onnx_path), providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name
    max_err = 0.0
    refs: list[tuple[str, np.ndarray, np.ndarray]] = []
    with torch.no_grad():
        for label, sample in parity_samples():
            ort_out = session.run(None, {input_name: sample})[0]
            pt_out = module(torch.from_numpy(sample)).numpy()
            if ort_out.shape != pt_out.shape:
                raise RuntimeError(f"{model_id} ({label}) shape mismatch: ort={ort_out.shape} pt={pt_out.shape}")
            err = float(np.max(np.abs(ort_out - pt_out)))
            max_err = max(max_err, err)
            refs.append((label, sample, ort_out))
            print(f"  [torch] {model_id}/{label}: max_abs_err={err:.6e}", flush=True)
    if max_err >= 1e-4:
        raise RuntimeError(f"{model_id} PyTorch parity error {max_err:.6e} >= 1e-4")
    return max_err, refs


def convert_to_coreml(
    model_id: str,
    coreml_name: str,
    module: StaticONNXModule,
    refs: list[tuple[str, np.ndarray, np.ndarray]],
    out_dir: Path,
    compile_model: bool,
) -> None:
    import coremltools as ct

    module.eval()
    sample = torch.from_numpy(refs[0][1])
    traced = torch.jit.trace(module, sample)

    def build_and_check(precision, tol: float):
        mlmodel = ct.convert(
            traced,
            convert_to="mlprogram",
            inputs=[ct.TensorType(name="input", shape=INPUT_SHAPE, dtype=np.float32)],
            outputs=[ct.TensorType(name="output", dtype=np.float32)],
            minimum_deployment_target=ct.target.iOS18,
            compute_precision=precision,
        )
        max_err = 0.0
        if sys.platform == "darwin":
            for label, inp, expected in refs:
                pred = mlmodel.predict({"input": inp})["output"]
                err = float(np.max(np.abs(pred - expected)))
                max_err = max(max_err, err)
                print(f"  [coreml-{precision.name}] {coreml_name}/{label}: max_abs_err={err:.6e}", flush=True)
        return mlmodel, max_err

    mlmodel, err_fp16 = build_and_check(ct.precision.FLOAT16, 0.015)
    if sys.platform == "darwin" and err_fp16 >= 0.015:
        print(f"  [coreml] {coreml_name} fp16 err {err_fp16:.6e} >= 0.015; falling back to FLOAT32", flush=True)
        mlmodel, err_fp32 = build_and_check(ct.precision.FLOAT32, 1e-3)
        if err_fp32 >= 1e-3:
            raise RuntimeError(f"{coreml_name} CoreML fp32 parity error {err_fp32:.6e} >= 1e-3")

    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="clearwater-coreml-") as tmp:
        pkg_path = Path(tmp) / f"{coreml_name}.mlpackage"
        mlmodel.save(str(pkg_path))
        if compile_model:
            compiled = out_dir / f"{coreml_name}.mlmodelc"
            if compiled.exists():
                shutil.rmtree(compiled)
            subprocess.run(["xcrun", "coremlcompiler", "compile", str(pkg_path), str(out_dir)], check=True)
            if not compiled.is_dir():
                raise RuntimeError(f"Expected compiled model at {compiled}")
            print(f"  [compiled] {compiled}", flush=True)
        else:
            dest = out_dir / f"{coreml_name}.mlpackage"
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(pkg_path, dest)
            print(f"  [saved] {dest}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert bundled ClearWater ONNX models to CoreML.")
    parser.add_argument("--verify-torch", action="store_true", help="Only verify SHA-256 and ONNX->PyTorch parity.")
    parser.add_argument("--compile", action="store_true", help="Compile .mlpackage to .mlmodelc via xcrun coremlcompiler.")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT_DIR, help="Output directory for CoreML models.")
    args = parser.parse_args()

    torch.set_num_threads(4)
    for model_id, coreml_name in MODEL_SPECS:
        onnx_path = verify_manifest_model(model_id)
        print(f"Verified {model_id}.onnx ({onnx_path.stat().st_size} bytes)", flush=True)
        module = StaticONNXModule(onnx_path, INPUT_SHAPE)
        max_err, refs = verify_torch_parity(model_id, onnx_path, module)
        print(f"PASS {model_id} -> PyTorch (max_abs_err={max_err:.6e})", flush=True)
        if not args.verify_torch:
            convert_to_coreml(model_id, coreml_name, module, refs, args.out, args.compile)


if __name__ == "__main__":
    main()
