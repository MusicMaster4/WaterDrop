package dev.jubarte.waterdrop.ui.components

import android.graphics.drawable.BitmapDrawable
import android.animation.ValueAnimator
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Movie
import androidx.compose.material3.Icon
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import coil.imageLoader
import coil.request.ImageRequest
import coil.size.Size
import dev.jubarte.waterdrop.data.WaterDropApi
import dev.jubarte.waterdrop.ui.theme.Noir
import kotlinx.coroutines.delay
import kotlin.math.min

@Composable
fun VideoFrames(base: String, id: String, modifier: Modifier) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var sheet by remember(base, id) { mutableStateOf<ImageBitmap?>(null) }
    val frame = remember(id) { mutableIntStateOf(0) }
    LaunchedEffect(lifecycle, base, id) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            val request = ImageRequest.Builder(context)
                .data(WaterDropApi.joinUrl(base, "api/files/$id/frames"))
                .allowHardware(false).size(Size.ORIGINAL).build()
            val bitmap = (context.imageLoader.execute(request).drawable as? BitmapDrawable)?.bitmap
                ?: return@repeatOnLifecycle
            if (bitmap.width != 1536 || bitmap.height != 800) return@repeatOnLifecycle
            sheet = bitmap.asImageBitmap()
            while (ValueAnimator.areAnimatorsEnabled()) {
                delay(250)
                frame.intValue = (frame.intValue + 1) % 30
            }
        }
    }
    val image = sheet
    if (image == null) {
        Box(modifier, contentAlignment = Alignment.Center) {
            Icon(Icons.Rounded.Movie, "Video", tint = Noir.Silver)
        }
    } else {
        Canvas(modifier) {
            val i = frame.intValue
            val scale = min(size.width / 256, size.height / 160)
            val dest = IntSize((256 * scale).toInt(), (160 * scale).toInt())
            drawImage(
                image, srcOffset = IntOffset(i % 6 * 256, i / 6 * 160), srcSize = IntSize(256, 160),
                dstOffset = IntOffset((size.width.toInt() - dest.width) / 2, (size.height.toInt() - dest.height) / 2),
                dstSize = dest,
            )
        }
    }
}
