package app.adminhelper.phone;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.NotFoundException;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.common.HybridBinarizer;

import java.util.Collections;
import java.util.EnumMap;
import java.util.Map;

/** Finds a QR code in the brightness plane of a camera picture. No Android classes, so it can be tested on the Mac. */
final class Qr {
    private final MultiFormatReader reader = new MultiFormatReader();

    Qr() {
        Map<DecodeHintType, Object> h = new EnumMap<>(DecodeHintType.class);
        h.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        h.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
        reader.setHints(h);
    }

    String read(byte[] y, int stride, int w, int h) {
        try {
            return reader.decodeWithState(new BinaryBitmap(new HybridBinarizer(new PlanarYUVLuminanceSource(y, stride, h, 0, 0, w, h, false)))).getText();
        } catch (NotFoundException e) {
            return null;
        } finally {
            reader.reset();
        }
    }
}
