package expo.modules.receiptocr

import android.net.Uri
import java.io.File
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ReceiptOcrModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("VaultlineReceiptOcr")

    AsyncFunction("recognize") { imageUri: String, promise: Promise ->
      try {
        val context = checkNotNull(appContext.reactContext)
        val parsedUri = Uri.parse(imageUri)
        val resolvedUri = if (parsedUri.scheme == null) Uri.fromFile(File(imageUri)) else parsedUri
        val image = InputImage.fromFilePath(context, resolvedUri)
        val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
        try {
          recognizer.process(image)
            .addOnSuccessListener { result ->
              promise.resolve(mapOf(
                "text" to result.text,
                "lines" to result.textBlocks.flatMap { block ->
                  block.lines.mapNotNull { line ->
                    line.boundingBox?.let { box ->
                      mapOf(
                        "text" to line.text,
                        "left" to box.left,
                        "top" to box.top,
                        "right" to box.right,
                        "bottom" to box.bottom
                      )
                    }
                  }
                }
              ))
            }
            .addOnFailureListener { error -> promise.reject("OCR_FAILED", error.message, error) }
            .addOnCompleteListener { recognizer.close() }
        } catch (error: Exception) {
          recognizer.close()
          throw error
        }
      } catch (error: Exception) {
        promise.reject("OCR_FAILED", error.message, error)
      }
    }
  }
}
