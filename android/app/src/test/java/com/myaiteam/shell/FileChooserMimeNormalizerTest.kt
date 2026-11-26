package com.myaiteam.shell

import org.junit.Assert.assertArrayEquals
import org.junit.Test

class FileChooserMimeNormalizerTest {

    @Test
    fun returnsWildcardWhenAcceptTypesNullEmptyOrBlank() {
        assertArrayEquals(arrayOf("*/*"), FileChooserMimeNormalizer.normalizeAcceptTypes(null))
        assertArrayEquals(arrayOf("*/*"), FileChooserMimeNormalizer.normalizeAcceptTypes(emptyArray()))
        assertArrayEquals(arrayOf("*/*"), FileChooserMimeNormalizer.normalizeAcceptTypes(arrayOf("", "  ", null)))
    }

    @Test
    fun fallsBackToImageWildcardWhenCaptureEnabledWithEmptyAcceptTypes() {
        assertArrayEquals(
            arrayOf("image/*"),
            FileChooserMimeNormalizer.normalizeAcceptTypes(emptyArray(), isCaptureEnabled = true)
        )
    }

    @Test
    fun splitsCommaSeparatedMimeAndExtensionsAndDeduplicates() {
        val result = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("image/png, image/jpeg , .webp, .JPG, .gif, .png")
        )
        assertArrayEquals(
            arrayOf("image/png", "image/jpeg", "image/webp", "image/gif"),
            result
        )
    }

    @Test
    fun normalizesUppercaseExtensionsBareTokensAndMimeParameters() {
        val result = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".PNG", "jpeg", ".HEIC", ".BMP", ".SVG", "Image/WEBP; charset=utf-8")
        )
        assertArrayEquals(
            arrayOf("image/png", "image/jpeg", "image/heic", "image/bmp", "image/svg+xml", "image/webp"),
            result
        )
    }

    @Test
    fun collapsesSpecificSubtypesWhenTypeWildcardIsPresent() {
        val onlyImages = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("image/*", ".png", ".jpg", "image/webp")
        )
        assertArrayEquals(arrayOf("image/*"), onlyImages)

        val mixed = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("image/*", "application/pdf", ".png", ".jpeg")
        )
        assertArrayEquals(arrayOf("image/*", "application/pdf"), mixed)
    }

    @Test
    fun collapsesEverythingToGlobalWildcardWhenPresent() {
        val result = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("image/png", "*/*", "application/pdf")
        )
        assertArrayEquals(arrayOf("*/*"), result)

        val standaloneWithCapture = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("*/*"),
            isCaptureEnabled = true
        )
        assertArrayEquals(arrayOf("*/*"), standaloneWithCapture)

        val resolverWildcard = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".png", ".any"),
            isCaptureEnabled = true,
            extensionToMime = { ext -> if (ext == "any") "*/*" else null }
        )
        assertArrayEquals(arrayOf("*/*"), resolverWildcard)
    }

    @Test
    fun filtersInvalidTokensAndFallsBackSafely() {
        val invalidOnly = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(
                "*/png", ".*", "..png", "ima*ge/png", "image/p*ng",
                "image*/png", "image/png*", "not a mime", "image/*/*", ""
            )
        )
        assertArrayEquals(arrayOf("*/*"), invalidOnly)

        val mixedWithInvalid = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("*/png", "..png", "ima*ge/png", "image*/png", "image/png*", ".webp", "bad token", "image/*/*")
        )
        assertArrayEquals(arrayOf("image/webp"), mixedWithInvalid)
    }

    @Test
    fun rejectsTraversalPunctuationAndControlCharTokens() {
        val traversalAndPunctuationOnly = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(
                "../png", "./png", "../..", "image/.png", "image/..png",
                "!/!", "^/$", "-/-", "_/_", "image/png\u0000", "image/png\u007f"
            )
        )
        assertArrayEquals(arrayOf("*/*"), traversalAndPunctuationOnly)

        val mixedWithControlAndTraversal = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf("../png", "./png", "image/.png", "image/..png", "!/!", "image/png\u0000", ".bmp")
        )
        assertArrayEquals(arrayOf("image/bmp"), mixedWithControlAndTraversal)

        val resolverReturningTraversalOrControl = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".foo", ".bar"),
            extensionToMime = { ext ->
                when (ext) {
                    "foo" -> "../png"
                    "bar" -> "image/png\u0000"
                    else -> null
                }
            }
        )
        assertArrayEquals(arrayOf("*/*"), resolverReturningTraversalOrControl)
    }

    @Test
    fun delegatesUnknownExtensionsToInjectedResolverAndFallsBackOnUnknownImageExt() {
        val withCustomResolver = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".bin", ".pdf"),
            extensionToMime = { ext ->
                if (ext == "bin") "application/octet-stream; charset=binary" else null
            }
        )
        assertArrayEquals(arrayOf("application/octet-stream", "application/pdf"), withCustomResolver)

        val explicitImageExtWithoutResolver = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".png"),
            extensionToMime = { null }
        )
        assertArrayEquals(arrayOf("image/png"), explicitImageExtWithoutResolver)

        val unmappedImageExtensionHintFallback = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".dng"),
            isCaptureEnabled = false,
            extensionToMime = { null }
        )
        assertArrayEquals(arrayOf("image/*"), unmappedImageExtensionHintFallback)

        val unmappedImageExtResolved = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".dng"),
            extensionToMime = { ext -> if (ext == "dng") "image/x-adobe-dng" else null }
        )
        assertArrayEquals(arrayOf("image/x-adobe-dng"), unmappedImageExtResolved)

        val captureEnabledUnknownExtFallback = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".unknownext"),
            isCaptureEnabled = true,
            extensionToMime = { null }
        )
        assertArrayEquals(arrayOf("image/*"), captureEnabledUnknownExtFallback)

        val unknownOnly = FileChooserMimeNormalizer.normalizeAcceptTypes(
            arrayOf(".unknownext"),
            isCaptureEnabled = false,
            extensionToMime = { null }
        )
        assertArrayEquals(arrayOf("*/*"), unknownOnly)
    }
}
