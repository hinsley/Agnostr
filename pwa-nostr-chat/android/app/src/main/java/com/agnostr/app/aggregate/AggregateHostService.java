package com.agnostr.app.aggregate;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import androidx.core.app.NotificationCompat;
import com.agnostr.app.MainActivity;
import com.agnostr.app.R;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Foreground MediaProjection screen-capture service for Agnostr Aggregate Host.
 * Complies with Android 14+ / SDK 36 rules: starts foreground with
 * FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION before obtaining MediaProjection and
 * registers MediaProjection.Callback before creating the VirtualDisplay.
 */
public class AggregateHostService extends Service {
    public static final String ACTION_START = "com.agnostr.app.aggregate.ACTION_START";
    public static final String ACTION_STOP = "com.agnostr.app.aggregate.ACTION_STOP";
    public static final String ACTION_UPDATE_CONFIG = "com.agnostr.app.aggregate.ACTION_UPDATE_CONFIG";

    public static final String EXTRA_RESULT_CODE = "resultCode";
    public static final String EXTRA_RESULT_DATA = "resultData";
    public static final String EXTRA_MAX_WIDTH = "maxWidth";
    public static final String EXTRA_MAX_FPS = "maxFps";
    public static final String EXTRA_JPEG_QUALITY = "jpegQuality";

    public static final int DEFAULT_MAX_WIDTH = 720;
    public static final int MIN_MAX_WIDTH = 320;
    public static final int MAX_MAX_WIDTH = 1280;

    public static final int DEFAULT_MAX_FPS = 12;
    public static final int MIN_MAX_FPS = 3;
    public static final int MAX_MAX_FPS = 24;

    public static final int DEFAULT_JPEG_QUALITY = 62;
    public static final int MIN_JPEG_QUALITY = 45;
    public static final int MAX_JPEG_QUALITY = 85;

    private static final String CHANNEL_ID = "agnostr_aggregate_host";
    private static final int NOTIFICATION_ID = 4109;

    public interface HostListener {
        void onFrame(int width, int height, String jpegBase64, long tsMs);
        void onStateChanged(boolean capturing, boolean accessibilityEnabled, int width, int height, String error);
    }

    private static volatile HostListener hostListener;
    private static volatile AggregateHostService runningService;
    private static volatile boolean capturingFlag = false;
    private static volatile int currentCaptureWidth = 0;
    private static volatile int currentCaptureHeight = 0;
    private static volatile int configuredMaxWidth = DEFAULT_MAX_WIDTH;
    private static volatile int configuredMaxFps = DEFAULT_MAX_FPS;
    private static volatile int configuredJpegQuality = DEFAULT_JPEG_QUALITY;

    private final AtomicBoolean encodingInFlight = new AtomicBoolean(false);
    private final AtomicBoolean tearingDown = new AtomicBoolean(false);

    private HandlerThread captureThread;
    private Handler captureHandler;
    private MediaProjection mediaProjection;
    private MediaProjection.Callback projectionCallback;
    private VirtualDisplay virtualDisplay;
    private ImageReader imageReader;

    private int displayWidth = 0;
    private int displayHeight = 0;
    private int displayDensityDpi = DisplayMetrics.DENSITY_DEFAULT;
    private int captureWidth = 0;
    private int captureHeight = 0;
    private long lastFrameTsMs = 0L;

    // Reused buffers on captureThread to keep per-frame allocations minimal
    private Bitmap reusablePaddedBitmap;
    private Bitmap reusableCroppedBitmap;
    private Canvas reusableCropCanvas;
    private final ByteArrayOutputStream jpegBuffer = new ByteArrayOutputStream(64 * 1024);

    public static void setListener(HostListener listener) {
        hostListener = listener;
    }

    public static boolean isCapturing() {
        return capturingFlag && runningService != null;
    }

    public static int getCaptureWidth() {
        return currentCaptureWidth;
    }

    public static int getCaptureHeight() {
        return currentCaptureHeight;
    }

    public static int getConfiguredMaxWidth() {
        return configuredMaxWidth;
    }

    public static int getConfiguredMaxFps() {
        return configuredMaxFps;
    }

    public static int getConfiguredJpegQuality() {
        return configuredJpegQuality;
    }

    public static int clampMaxWidth(int value) {
        return Math.max(MIN_MAX_WIDTH, Math.min(MAX_MAX_WIDTH, value));
    }

    public static int clampMaxFps(int value) {
        return Math.max(MIN_MAX_FPS, Math.min(MAX_MAX_FPS, value));
    }

    public static int clampJpegQuality(int value) {
        return Math.max(MIN_JPEG_QUALITY, Math.min(MAX_JPEG_QUALITY, value));
    }

    public static void updateConfig(int maxWidth, int maxFps, int jpegQuality) {
        configuredMaxWidth = clampMaxWidth(maxWidth);
        configuredMaxFps = clampMaxFps(maxFps);
        configuredJpegQuality = clampJpegQuality(jpegQuality);
        AggregateHostService service = runningService;
        if (service != null) {
            service.applyLiveConfigUpdate();
        }
    }

    public static void requestStop(Context context) {
        AggregateHostService service = runningService;
        if (service != null) {
            service.stopCaptureInternal(null);
            return;
        }
        capturingFlag = false;
        currentCaptureWidth = 0;
        currentCaptureHeight = 0;
        if (context != null) {
            try {
                context.stopService(new Intent(context, AggregateHostService.class));
            } catch (Exception ignored) {
                // Service already stopped
            }
        }
    }

    public static void notifyAccessibilityChanged(boolean enabled) {
        HostListener listener = hostListener;
        if (listener != null) {
            listener.onStateChanged(
                isCapturing(),
                enabled,
                currentCaptureWidth,
                currentCaptureHeight,
                null
            );
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopCaptureInternal(null);
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        if (ACTION_STOP.equals(action)) {
            stopCaptureInternal(null);
            return START_NOT_STICKY;
        }
        if (ACTION_UPDATE_CONFIG.equals(action)) {
            int maxWidth = intent.getIntExtra(EXTRA_MAX_WIDTH, configuredMaxWidth);
            int maxFps = intent.getIntExtra(EXTRA_MAX_FPS, configuredMaxFps);
            int jpegQuality = intent.getIntExtra(EXTRA_JPEG_QUALITY, configuredJpegQuality);
            updateConfig(maxWidth, maxFps, jpegQuality);
            return START_NOT_STICKY;
        }

        // ACTION_START
        int resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED);
        Intent resultData = getProjectionIntentExtra(intent);
        configuredMaxWidth = clampMaxWidth(intent.getIntExtra(EXTRA_MAX_WIDTH, configuredMaxWidth));
        configuredMaxFps = clampMaxFps(intent.getIntExtra(EXTRA_MAX_FPS, configuredMaxFps));
        configuredJpegQuality = clampJpegQuality(
            intent.getIntExtra(EXTRA_JPEG_QUALITY, configuredJpegQuality)
        );

        // CRITICAL Android 14+/SDK 36 requirement:
        // Enter foreground with FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION BEFORE getMediaProjection().
        ensureNotificationChannel();
        Notification notification = buildForegroundNotification();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception err) {
            emitState(false, 0, 0, "Could not start screen sharing service: " + err.getMessage());
            stopSelf();
            return START_NOT_STICKY;
        }

        if (resultCode != Activity.RESULT_OK || resultData == null) {
            stopCaptureInternal("Missing screen capture permission token.");
            return START_NOT_STICKY;
        }

        startProjectionPipeline(resultCode, resultData);
        return START_NOT_STICKY;
    }

    @SuppressWarnings("deprecation")
    private Intent getProjectionIntentExtra(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent.class);
        }
        return intent.getParcelableExtra(EXTRA_RESULT_DATA);
    }

    private void startProjectionPipeline(int resultCode, Intent resultData) {
        releaseCaptureObjects();
        tearingDown.set(false);
        encodingInFlight.set(false);
        lastFrameTsMs = 0L;

        MediaProjectionManager mpm =
            (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (mpm == null) {
            stopCaptureInternal("MediaProjectionManager is unavailable on this device.");
            return;
        }

        MediaProjection projection;
        try {
            projection = mpm.getMediaProjection(resultCode, resultData);
        } catch (Exception err) {
            stopCaptureInternal("Failed to acquire MediaProjection: " + err.getMessage());
            return;
        }
        if (projection == null) {
            stopCaptureInternal("MediaProjection returned null.");
            return;
        }

        captureThread = new HandlerThread("AggregateCaptureThread");
        captureThread.start();
        captureHandler = new Handler(captureThread.getLooper());
        mediaProjection = projection;

        // CRITICAL Android 14+/SDK 36 requirement:
        // Register MediaProjection.Callback BEFORE calling createVirtualDisplay().
        projectionCallback = new MediaProjection.Callback() {
            @Override
            public void onStop() {
                if (!tearingDown.get()) {
                    stopCaptureInternal("Screen sharing ended by Android system.");
                }
            }
        };
        mediaProjection.registerCallback(projectionCallback, captureHandler);

        readRealDisplayMetrics();
        int[] scaled = computeScaledEvenDimensions(displayWidth, displayHeight, configuredMaxWidth);
        captureWidth = scaled[0];
        captureHeight = scaled[1];

        try {
            imageReader = ImageReader.newInstance(captureWidth, captureHeight, PixelFormat.RGBA_8888, 2);
            imageReader.setOnImageAvailableListener(this::onImageAvailable, captureHandler);

            virtualDisplay = mediaProjection.createVirtualDisplay(
                "AgnostrAggregateHost",
                captureWidth,
                captureHeight,
                displayDensityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                imageReader.getSurface(),
                null,
                captureHandler
            );
        } catch (Exception err) {
            stopCaptureInternal("Failed to start virtual display: " + err.getMessage());
            return;
        }

        runningService = this;
        capturingFlag = true;
        currentCaptureWidth = captureWidth;
        currentCaptureHeight = captureHeight;
        emitState(true, captureWidth, captureHeight, null);
    }

    private void applyLiveConfigUpdate() {
        Handler handler = captureHandler;
        if (handler == null || !capturingFlag || tearingDown.get()) {
            return;
        }
        handler.post(() -> {
            if (tearingDown.get() || virtualDisplay == null || mediaProjection == null) {
                return;
            }
            readRealDisplayMetrics();
            int[] scaled = computeScaledEvenDimensions(displayWidth, displayHeight, configuredMaxWidth);
            int targetW = scaled[0];
            int targetH = scaled[1];
            if (targetW == captureWidth && targetH == captureHeight) {
                return;
            }
            try {
                ImageReader nextReader = ImageReader.newInstance(
                    targetW,
                    targetH,
                    PixelFormat.RGBA_8888,
                    2
                );
                nextReader.setOnImageAvailableListener(this::onImageAvailable, captureHandler);
                virtualDisplay.resize(targetW, targetH, displayDensityDpi);
                virtualDisplay.setSurface(nextReader.getSurface());

                ImageReader oldReader = imageReader;
                imageReader = nextReader;
                if (oldReader != null) {
                    oldReader.setOnImageAvailableListener(null, null);
                    oldReader.close();
                }

                captureWidth = targetW;
                captureHeight = targetH;
                currentCaptureWidth = targetW;
                currentCaptureHeight = targetH;
                emitState(true, targetW, targetH, null);
            } catch (Exception ignored) {
                // Keep existing VirtualDisplay geometry if resize is rejected
            }
        });
    }

    private void onImageAvailable(ImageReader reader) {
        if (tearingDown.get()) {
            return;
        }
        Image image = null;
        try {
            image = reader.acquireLatestImage();
            if (image == null) {
                return;
            }

            long nowMs = System.currentTimeMillis();
            long minIntervalMs = Math.max(1L, 1000L / Math.max(MIN_MAX_FPS, configuredMaxFps));
            if (nowMs - lastFrameTsMs < minIntervalMs) {
                return;
            }
            if (!encodingInFlight.compareAndSet(false, true)) {
                return;
            }

            try {
                int imgWidth = image.getWidth();
                int imgHeight = image.getHeight();
                Image.Plane[] planes = image.getPlanes();
                if (planes == null || planes.length == 0 || imgWidth <= 0 || imgHeight <= 0) {
                    return;
                }

                Image.Plane plane = planes[0];
                ByteBuffer buffer = plane.getBuffer();
                if (buffer == null) {
                    return;
                }
                int pixelStride = plane.getPixelStride();
                int rowStride = plane.getRowStride();
                int rowPadding = Math.max(0, rowStride - pixelStride * imgWidth);
                int paddedWidth = imgWidth + (pixelStride > 0 ? (rowPadding / pixelStride) : 0);

                if (reusablePaddedBitmap == null
                    || reusablePaddedBitmap.isRecycled()
                    || reusablePaddedBitmap.getWidth() != paddedWidth
                    || reusablePaddedBitmap.getHeight() != imgHeight) {
                    if (reusablePaddedBitmap != null && !reusablePaddedBitmap.isRecycled()) {
                        reusablePaddedBitmap.recycle();
                    }
                    reusablePaddedBitmap = Bitmap.createBitmap(
                        paddedWidth,
                        imgHeight,
                        Bitmap.Config.ARGB_8888
                    );
                }

                buffer.rewind();
                reusablePaddedBitmap.copyPixelsFromBuffer(buffer);

                Bitmap encodeSource;
                if (paddedWidth == imgWidth) {
                    encodeSource = reusablePaddedBitmap;
                } else {
                    if (reusableCroppedBitmap == null
                        || reusableCroppedBitmap.isRecycled()
                        || reusableCroppedBitmap.getWidth() != imgWidth
                        || reusableCroppedBitmap.getHeight() != imgHeight) {
                        if (reusableCroppedBitmap != null && !reusableCroppedBitmap.isRecycled()) {
                            reusableCroppedBitmap.recycle();
                        }
                        reusableCroppedBitmap = Bitmap.createBitmap(
                            imgWidth,
                            imgHeight,
                            Bitmap.Config.ARGB_8888
                        );
                        reusableCropCanvas = new Canvas(reusableCroppedBitmap);
                    }
                    Rect srcRect = new Rect(0, 0, imgWidth, imgHeight);
                    Rect dstRect = new Rect(0, 0, imgWidth, imgHeight);
                    reusableCropCanvas.drawBitmap(reusablePaddedBitmap, srcRect, dstRect, null);
                    encodeSource = reusableCroppedBitmap;
                }

                jpegBuffer.reset();
                encodeSource.compress(
                    Bitmap.CompressFormat.JPEG,
                    clampJpegQuality(configuredJpegQuality),
                    jpegBuffer
                );
                byte[] jpegBytes = jpegBuffer.toByteArray();
                String b64 = Base64.encodeToString(jpegBytes, Base64.NO_WRAP);
                lastFrameTsMs = nowMs;

                HostListener listener = hostListener;
                if (listener != null && !tearingDown.get()) {
                    listener.onFrame(imgWidth, imgHeight, b64, nowMs);
                }
            } finally {
                encodingInFlight.set(false);
            }
        } catch (Exception ignored) {
            // Skip malformed/raced frame cleanly
        } finally {
            if (image != null) {
                try {
                    image.close();
                } catch (Exception ignored) {
                    // Ignore close error
                }
            }
        }
    }

    private void readRealDisplayMetrics() {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        displayDensityDpi = Math.max(DisplayMetrics.DENSITY_LOW, dm.densityDpi);
        displayWidth = Math.max(1, dm.widthPixels);
        displayHeight = Math.max(1, dm.heightPixels);

        WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        if (wm != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Rect bounds = wm.getCurrentWindowMetrics().getBounds();
                if (bounds.width() > 0 && bounds.height() > 0) {
                    displayWidth = bounds.width();
                    displayHeight = bounds.height();
                }
            } else {
                readLegacyRealDisplayMetrics(wm);
            }
        }
    }

    @SuppressWarnings("deprecation")
    private void readLegacyRealDisplayMetrics(WindowManager wm) {
        DisplayMetrics real = new DisplayMetrics();
        if (wm.getDefaultDisplay() != null) {
            wm.getDefaultDisplay().getRealMetrics(real);
            if (real.widthPixels > 0 && real.heightPixels > 0) {
                displayWidth = real.widthPixels;
                displayHeight = real.heightPixels;
            }
            if (real.densityDpi > 0) {
                displayDensityDpi = real.densityDpi;
            }
        }
    }

    public static int[] computeScaledEvenDimensions(int srcW, int srcH, int maxWidth) {
        int clampedMax = clampMaxWidth(maxWidth);
        int safeW = Math.max(2, srcW);
        int safeH = Math.max(2, srcH);
        int outW = safeW;
        int outH = safeH;
        if (safeW > clampedMax) {
            double ratio = (double) clampedMax / (double) safeW;
            outW = clampedMax;
            outH = (int) Math.round(safeH * ratio);
        }
        outW = Math.max(2, (outW / 2) * 2);
        outH = Math.max(2, (outH / 2) * 2);
        return new int[] { outW, outH };
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    getString(R.string.aggregate_notif_channel_name),
                    NotificationManager.IMPORTANCE_LOW
                );
                channel.setDescription(getString(R.string.aggregate_notif_body));
                channel.setShowBadge(false);
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildForegroundNotification() {
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPending = PendingIntent.getActivity(this, 101, openIntent, pendingFlags);

        Intent stopIntent = new Intent(this, AggregateHostService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(this, 102, stopIntent, pendingFlags);

        int iconRes = getApplicationInfo().icon;
        if (iconRes == 0) {
            iconRes = android.R.drawable.ic_menu_share;
        }

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(iconRes)
            .setContentTitle(getString(R.string.aggregate_notif_title))
            .setContentText(getString(R.string.aggregate_notif_body))
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openPending)
            .addAction(0, getString(R.string.aggregate_notif_stop), stopPending)
            .build();
    }

    private void emitState(boolean capturing, int width, int height, String error) {
        HostListener listener = hostListener;
        if (listener != null) {
            boolean axEnabled = AggregateAccessibilityService.isEnabled(getApplicationContext());
            listener.onStateChanged(capturing, axEnabled, width, height, error);
        }
    }

    private void releaseCaptureObjects() {
        if (virtualDisplay != null) {
            try {
                virtualDisplay.release();
            } catch (Exception ignored) {
                // Ignore
            }
            virtualDisplay = null;
        }
        if (imageReader != null) {
            try {
                imageReader.setOnImageAvailableListener(null, null);
                imageReader.close();
            } catch (Exception ignored) {
                // Ignore
            }
            imageReader = null;
        }
        if (mediaProjection != null) {
            try {
                if (projectionCallback != null) {
                    mediaProjection.unregisterCallback(projectionCallback);
                }
            } catch (Exception ignored) {
                // Ignore
            }
            try {
                mediaProjection.stop();
            } catch (Exception ignored) {
                // Ignore
            }
            mediaProjection = null;
            projectionCallback = null;
        }
        if (captureThread != null) {
            try {
                captureThread.quitSafely();
            } catch (Exception ignored) {
                // Ignore
            }
            captureThread = null;
            captureHandler = null;
        }
        if (reusablePaddedBitmap != null && !reusablePaddedBitmap.isRecycled()) {
            reusablePaddedBitmap.recycle();
        }
        reusablePaddedBitmap = null;
        if (reusableCroppedBitmap != null && !reusableCroppedBitmap.isRecycled()) {
            reusableCroppedBitmap.recycle();
        }
        reusableCroppedBitmap = null;
        reusableCropCanvas = null;
    }

    private void stopCaptureInternal(String error) {
        if (!tearingDown.compareAndSet(false, true)) {
            return;
        }
        boolean wasCapturing = capturingFlag || runningService == this;
        capturingFlag = false;
        currentCaptureWidth = 0;
        currentCaptureHeight = 0;
        if (runningService == this) {
            runningService = null;
        }
        releaseCaptureObjects();
        if (wasCapturing || error != null) {
            emitState(false, 0, 0, error);
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // Ignore
        }
        stopSelf();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (capturingFlag && !tearingDown.get()) {
            applyLiveConfigUpdate();
        }
    }

    @Override
    public void onDestroy() {
        stopCaptureInternal(null);
        super.onDestroy();
    }
}
