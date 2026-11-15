import {createRequire} from 'node:module';
import {mkdir,copyFile} from 'node:fs/promises';
const require=createRequire(new URL('../editor/package.json',import.meta.url));
const {build}=require('esbuild');
await mkdir(new URL('./generated/desktop-assets/',import.meta.url),{recursive:true});
await build({entryPoints:[new URL('./feasibility.ts',import.meta.url).pathname.replace(/^\/([A-Z]:)/,'$1'),new URL('./video-worker.ts',import.meta.url).pathname.replace(/^\/([A-Z]:)/,'$1')],bundle:true,format:'esm',target:'es2022',outdir:new URL('./generated/desktop-assets/',import.meta.url).pathname.replace(/^\/([A-Z]:)/,'$1'),logLevel:'warning'});
await copyFile(new URL('./feasibility.html',import.meta.url),new URL('./generated/desktop-feasibility.html',import.meta.url));
