package com.fishese.clearwater;

import java.util.Locale;

final class ExportFilename {
    private ExportFilename() {}

    static boolean validateExportFilename(String name, String type, boolean allowAllDocuments) {
        if (name == null || name.isEmpty() || name.length() > 240 || name.equals(".") || name.equals("..") || !name.equals(name.trim())) {
            return false;
        }
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (c == '/' || c == '\\' || c < 0x20 || c == 0x7f) return false;
        }
        if (type == null) return false;
        String mime = type.toLowerCase(Locale.ROOT).trim();
        String lower = name.toLowerCase(Locale.ROOT);
        if ("image/jpeg".equals(mime)) return lower.endsWith(".jpg") || lower.endsWith(".jpeg");
        if ("image/png".equals(mime)) return lower.endsWith(".png");
        if ("video/mp4".equals(mime)) return lower.endsWith(".mp4");
        if (allowAllDocuments) {
            if ("application/json".equals(mime)) return lower.endsWith(".json");
            if ("application/zip".equals(mime)) return lower.endsWith(".zip");
        }
        return false;
    }

    static String withNumberedSuffix(String filename, int suffix) {
        if (suffix < 0) throw new IllegalArgumentException("Invalid export suffix.");
        if (suffix == 0) return filename;
        int dot = filename.lastIndexOf('.');
        String stem = dot > 0 ? filename.substring(0, dot) : filename;
        String ext = dot > 0 ? filename.substring(dot) : "";
        return stem + " (" + suffix + ")" + ext;
    }
}
