package app.adminhelper.phone;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.nio.ByteBuffer;
import java.util.Arrays;

/** Camera preview that looks for the Mac's pairing QR code and returns its text. */
public class ScanActivity extends Activity implements TextureView.SurfaceTextureListener {
    private TextureView view;
    private TextView hint;
    private HandlerThread thread;
    private Handler bg;
    private CameraDevice camera;
    private ImageReader reader;
    private Size size = new Size(1280, 720);
    private boolean done, opening;
    private final Qr qr = new Qr();

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        view = new TextureView(this);
        root.addView(view);
        hint = new TextView(this);
        hint.setText(getIntent().getBooleanExtra("paired", false) ? "On the Mac, press the phone button in a chat or a note. Point the camera at the code."
                : "Mac: Admin Helper → Settings → Phone → Connect a phone. Point the camera at the code.");
        hint.setTextColor(Color.WHITE);
        hint.setTextSize(16);
        hint.setGravity(Gravity.CENTER);
        hint.setBackgroundColor(0xB0000000);
        hint.setPadding(48, 48, 48, 140);
        root.addView(hint, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));
        setContentView(root);
        view.setSurfaceTextureListener(this);
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[] { Manifest.permission.CAMERA }, 1);
    }

    @Override protected void onResume() {
        super.onResume();
        thread = new HandlerThread("camera");
        thread.start();
        bg = new Handler(thread.getLooper());
        if (view.isAvailable()) open();
    }

    @Override protected void onPause() {
        close();
        thread.quitSafely();
        super.onPause();
    }

    @Override public void onRequestPermissionsResult(int code, String[] p, int[] r) {
        if (r.length > 0 && r[0] == PackageManager.PERMISSION_GRANTED) { if (view.isAvailable()) open(); }
        else hint.setText("Without the camera, go back and paste the code instead: on the Mac choose “Copy the code instead”.");
    }

    private void open() {
        if (camera != null || opening || checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return;
        CameraManager m = getSystemService(CameraManager.class);
        try {
            String id = null;
            for (String x : m.getCameraIdList()) {
                Integer f = m.getCameraCharacteristics(x).get(CameraCharacteristics.LENS_FACING);
                if (id == null || (f != null && f == CameraCharacteristics.LENS_FACING_BACK)) { id = x; if (f != null && f == CameraCharacteristics.LENS_FACING_BACK) break; }
            }
            if (id == null) { hint.setText("No camera found. Paste the code instead."); return; }
            Size[] all = m.getCameraCharacteristics(id).get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP).getOutputSizes(ImageFormat.YUV_420_888);
            size = Arrays.stream(all).filter(s -> s.getWidth() <= 1920 && s.getHeight() <= 1080)
                    .min((a, b) -> Integer.compare(Math.abs(a.getWidth() * a.getHeight() - 1280 * 720), Math.abs(b.getWidth() * b.getHeight() - 1280 * 720))).orElse(all[0]);
            opening = true;
            m.openCamera(id, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice c) {
                    opening = false;
                    if (isFinishing() || !thread.isAlive()) { c.close(); return; }
                    camera = c;
                    preview();
                }
                @Override public void onDisconnected(CameraDevice c) { opening = false; c.close(); camera = null; }
                @Override public void onError(CameraDevice c, int e) { opening = false; c.close(); camera = null; }
            }, null);
        } catch (CameraAccessException | SecurityException e) {
            opening = false;
            hint.setText("The camera can't be used right now. Paste the code instead.");
        }
    }

    @SuppressWarnings("deprecation")
    private void preview() {
        if (!view.isAvailable()) return;
        try {
            SurfaceTexture t = view.getSurfaceTexture();
            t.setDefaultBufferSize(size.getWidth(), size.getHeight());
            fit();
            Surface s = new Surface(t);
            reader = ImageReader.newInstance(size.getWidth(), size.getHeight(), ImageFormat.YUV_420_888, 2);
            reader.setOnImageAvailableListener(this::look, bg);
            CaptureRequest.Builder q = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            q.addTarget(s);
            q.addTarget(reader.getSurface());
            q.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            camera.createCaptureSession(Arrays.asList(s, reader.getSurface()), new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession cs) {
                    try { if (camera != null) cs.setRepeatingRequest(q.build(), null, bg); } catch (CameraAccessException | IllegalStateException e) { /* closed meanwhile */ }
                }
                @Override public void onConfigureFailed(CameraCaptureSession cs) { hint.setText("The camera can't be used right now. Paste the code instead."); }
            }, null);
        } catch (CameraAccessException | IllegalStateException e) {
            hint.setText("The camera can't be used right now. Paste the code instead.");
        }
    }

    /** The preview arrives stretched to the view; scale it back so it fills the screen undistorted. */
    private void fit() {
        float w = view.getWidth(), h = view.getHeight(), want = (float) size.getHeight() / size.getWidth();  // portrait
        if (w == 0 || h == 0) return;
        Matrix m = new Matrix();
        if (w / h > want) m.setScale(1, w / want / h, w / 2, h / 2); else m.setScale(h * want / w, 1, w / 2, h / 2);
        view.setTransform(m);
    }

    private void look(ImageReader r) {
        String text;
        try (Image i = r.acquireLatestImage()) {
            if (i == null || done) return;
            Image.Plane p = i.getPlanes()[0];
            ByteBuffer b = p.getBuffer();
            int stride = p.getRowStride();
            byte[] y = new byte[stride * i.getHeight()];
            b.get(y, 0, Math.min(b.remaining(), y.length));
            text = qr.read(y, stride, i.getWidth(), i.getHeight());
        } catch (IllegalStateException e) {
            return;  // closed meanwhile
        }
        if (text == null) return;
        boolean paired = getIntent().getBooleanExtra("paired", false);
        if (!text.startsWith(paired ? "adminhelper://open?" : "adminhelper://pair?")) {
            runOnUiThread(() -> hint.setText(paired ? "That is another QR code. On the Mac, press the phone button in a chat or a note and scan the code it shows."
                    : "That is another QR code. Scan the one in Admin Helper → Settings → Phone."));
            return;
        }
        done = true;
        runOnUiThread(() -> { setResult(RESULT_OK, new Intent().putExtra("link", text)); finish(); });
    }

    private void close() {
        if (camera != null) { camera.close(); camera = null; }
        if (reader != null) { reader.close(); reader = null; }
    }

    @Override public void onSurfaceTextureAvailable(SurfaceTexture s, int w, int h) { open(); }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture s, int w, int h) { fit(); }
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture s) { return true; }
    @Override public void onSurfaceTextureUpdated(SurfaceTexture s) { }
}
