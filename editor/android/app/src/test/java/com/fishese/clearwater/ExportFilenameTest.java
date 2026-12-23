package com.fishese.clearwater;

import static org.junit.Assert.*;
import org.junit.Test;

public class ExportFilenameTest {
    @Test public void validatesMediaAndDocumentExtensions() {
        assertTrue(ExportFilename.validateExportFilename("dive-restore.jpg", "image/jpeg", false));
        assertTrue(ExportFilename.validateExportFilename("dive.jpeg", "image/jpeg", false));
        assertTrue(ExportFilename.validateExportFilename("dive-restore.png", "image/png", false));
        assertTrue(ExportFilename.validateExportFilename("clip-restore.mp4", "video/mp4", false));
        assertFalse(ExportFilename.validateExportFilename("recipe.json", "application/json", false));
        assertTrue(ExportFilename.validateExportFilename("recipe.json", "application/json", true));
        assertTrue(ExportFilename.validateExportFilename("batch.zip", "application/zip", true));
    }

    @Test public void rejectsMismatchedTypesAndUnsafeNames() {
        assertFalse(ExportFilename.validateExportFilename("dive.png", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename("../dive.jpg", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename("dir/dive.jpg", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename("dir\\dive.jpg", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename(" dive.jpg", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename(".", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename("..", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename("", "image/jpeg", true));
        assertFalse(ExportFilename.validateExportFilename("dive.jpg", "image/webp", true));
    }

    @Test public void numbersCollisionsLikeEditor() {
        assertEquals("dive-restore.jpg", ExportFilename.withNumberedSuffix("dive-restore.jpg", 0));
        assertEquals("dive-restore (1).jpg", ExportFilename.withNumberedSuffix("dive-restore.jpg", 1));
        assertEquals("dive-restore (12).png", ExportFilename.withNumberedSuffix("dive-restore.png", 12));
        assertEquals("noext (2)", ExportFilename.withNumberedSuffix("noext", 2));
    }

    @Test(expected = IllegalArgumentException.class)
    public void rejectsNegativeSuffix() {
        ExportFilename.withNumberedSuffix("dive.jpg", -1);
    }
}
