package com.agnostr.app.aggregate;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Native Capacitor plugin enabling Android devices to run as an Agnostr Aggregate
 * remote desktop host (MediaProjection capture + Accessibility input injection).
 */
@CapacitorPlugin(name = "AgnostrAggregateHost")
public class AggregateHostPlugin extends Plugin {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private int pendingMaxWidth = AggregateHostService.DEFAULT_MAX_WIDTH;
    private int pendingMaxFps = AggregateHostService.DEFAULT_MAX_FPS;
    private int pendingJpegQuality = AggregateHostService.DEFAULT_JPEG_QUALITY;

    @Override
    public void load() {
        AggregateHostService.setListener(new AggregateHostService.HostListener() {
            @Override
            public void onFrame(int width, int height, String jpegBase64, long tsMs) {
                JSObject payload = new JSObject();
                payload.put("w", width);
                payload.put("h", height);
                payload.put("b64", jpegBase64);
                payload.put("ts", tsMs);
                notifyListeners("frame", payload);
            }

            @Override
            public void onStateChanged(
                boolean capturing,
                boolean accessibilityEnabled,
                int width,
                int height,
                String error
            ) {
                JSObject payload = new JSObject();
                payload.put("capturing", capturing);
                payload.put("accessibilityEnabled", accessibilityEnabled);
                payload.put("width", width);
                payload.put("height", height);
                if (error != null && !error.isEmpty()) {
                    payload.put("error", error);
                }
                notifyListeners("state", payload);
            }
        });
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        Context ctx = getContext();
        if (ctx != null) {
            AggregateHostService.notifyAccessibilityChanged(
                AggregateAccessibilityService.isEnabled(ctx)
            );
        }
    }

    @Override
    protected void handleOnDestroy() {
        AggregateHostService.setListener(null);
        super.handleOnDestroy();
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        ui.post(() -> {
            Context ctx = getContext();
            boolean capturing = AggregateHostService.isCapturing();
            boolean axEnabled = AggregateAccessibilityService.isEnabled(ctx);
            int[] dims = getRealDisplayDimensions(ctx);
            int width = capturing && AggregateHostService.getCaptureWidth() > 0
                ? AggregateHostService.getCaptureWidth()
                : dims[0];
            int height = capturing && AggregateHostService.getCaptureHeight() > 0
                ? AggregateHostService.getCaptureHeight()
                : dims[1];

            JSObject res = new JSObject();
            res.put("supported", true);
            res.put("capturing", capturing);
            res.put("accessibilityEnabled", axEnabled);
            res.put("deviceName", resolveDeviceName(ctx));
            res.put("model", resolveDeviceModel());
            res.put("width", width);
            res.put("height", height);
            res.put("androidSdk", Build.VERSION.SDK_INT);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void startCapture(PluginCall call) {
        ui.post(() -> {
            int maxWidth = AggregateHostService.clampMaxWidth(
                call.getInt("maxWidth", AggregateHostService.DEFAULT_MAX_WIDTH)
            );
            int maxFps = AggregateHostService.clampMaxFps(
                call.getInt("maxFps", AggregateHostService.DEFAULT_MAX_FPS)
            );
            int jpegQuality = AggregateHostService.clampJpegQuality(
                call.getInt("jpegQuality", AggregateHostService.DEFAULT_JPEG_QUALITY)
            );

            if (AggregateHostService.isCapturing()) {
                AggregateHostService.updateConfig(maxWidth, maxFps, jpegQuality);
                JSObject res = new JSObject();
                res.put("capturing", true);
                res.put("accessibilityEnabled", AggregateAccessibilityService.isEnabled(getContext()));
                res.put("width", AggregateHostService.getCaptureWidth());
                res.put("height", AggregateHostService.getCaptureHeight());
                call.resolve(res);
                return;
            }

            Context ctx = getContext();
            MediaProjectionManager mpm =
                (MediaProjectionManager) ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            if (mpm == null) {
                call.reject("Screen capture is not supported on this device.");
                return;
            }

            pendingMaxWidth = maxWidth;
            pendingMaxFps = maxFps;
            pendingJpegQuality = jpegQuality;

            Intent captureIntent = mpm.createScreenCaptureIntent();
            startActivityForResult(call, captureIntent, "handleScreenCaptureResult");
        });
    }

    @ActivityCallback
    private void handleScreenCaptureResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        Context ctx = getContext();
        boolean axEnabled = AggregateAccessibilityService.isEnabled(ctx);
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject stateObj = new JSObject();
            stateObj.put("capturing", false);
            stateObj.put("accessibilityEnabled", axEnabled);
            stateObj.put("width", 0);
            stateObj.put("height", 0);
            stateObj.put("error", "Screen capture permission denied.");
            notifyListeners("state", stateObj);
            call.reject("Screen capture permission denied.");
            return;
        }

        Intent serviceIntent = new Intent(ctx, AggregateHostService.class);
        serviceIntent.setAction(AggregateHostService.ACTION_START);
        serviceIntent.putExtra(AggregateHostService.EXTRA_RESULT_CODE, result.getResultCode());
        serviceIntent.putExtra(AggregateHostService.EXTRA_RESULT_DATA, result.getData());
        serviceIntent.putExtra(AggregateHostService.EXTRA_MAX_WIDTH, pendingMaxWidth);
        serviceIntent.putExtra(AggregateHostService.EXTRA_MAX_FPS, pendingMaxFps);
        serviceIntent.putExtra(AggregateHostService.EXTRA_JPEG_QUALITY, pendingJpegQuality);

        try {
            ContextCompat.startForegroundService(ctx, serviceIntent);
        } catch (Exception err) {
            call.reject("Unable to start Aggregate Host foreground service: " + err.getMessage());
            return;
        }

        int[] dims = getRealDisplayDimensions(ctx);
        int[] expected = AggregateHostService.computeScaledEvenDimensions(
            dims[0],
            dims[1],
            pendingMaxWidth
        );
        JSObject res = new JSObject();
        res.put("capturing", true);
        res.put("accessibilityEnabled", axEnabled);
        res.put("width", expected[0]);
        res.put("height", expected[1]);
        call.resolve(res);
    }

    @PluginMethod
    public void stopCapture(PluginCall call) {
        ui.post(() -> {
            AggregateHostService.requestStop(getContext());
            call.resolve(new JSObject().put("stopped", true));
        });
    }

    @PluginMethod
    public void updateCaptureConfig(PluginCall call) {
        ui.post(() -> {
            int maxWidth = AggregateHostService.clampMaxWidth(
                call.getInt("maxWidth", AggregateHostService.getConfiguredMaxWidth())
            );
            int maxFps = AggregateHostService.clampMaxFps(
                call.getInt("maxFps", AggregateHostService.getConfiguredMaxFps())
            );
            int jpegQuality = AggregateHostService.clampJpegQuality(
                call.getInt("jpegQuality", AggregateHostService.getConfiguredJpegQuality())
            );
            AggregateHostService.updateConfig(maxWidth, maxFps, jpegQuality);

            JSObject res = new JSObject();
            res.put("updated", true);
            res.put("maxWidth", maxWidth);
            res.put("maxFps", maxFps);
            res.put("jpegQuality", jpegQuality);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void openAccessibilitySettings(PluginCall call) {
        ui.post(() -> {
            try {
                Intent intent = new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                call.resolve(new JSObject().put("opened", true));
            } catch (Exception err) {
                call.reject("Could not open Android Accessibility Settings: " + err.getMessage());
            }
        });
    }

    @PluginMethod
    public void injectInput(PluginCall call) {
        ui.post(() -> {
            Context ctx = getContext();
            boolean axEnabled = AggregateAccessibilityService.isEnabled(ctx);
            JSObject msg = call.getObject("msg");
            if (msg == null) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("accessibilityEnabled", axEnabled);
                call.resolve(res);
                return;
            }

            String type = msg.optString("t", "");
            if ("cb".equals(type)) {
                String text = msg.optString("text", "");
                boolean copied = setSystemClipboard(ctx, text);
                JSObject res = new JSObject();
                res.put("ok", copied);
                res.put("accessibilityEnabled", axEnabled);
                call.resolve(res);
                return;
            }

            AggregateAccessibilityService axService = AggregateAccessibilityService.getInstance();
            if (axService == null) {
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("accessibilityEnabled", false);
                call.resolve(res);
                return;
            }

            boolean ok = axService.handleControlMessage(msg);
            JSObject res = new JSObject();
            res.put("ok", ok);
            res.put("accessibilityEnabled", true);
            call.resolve(res);
        });
    }

    private boolean setSystemClipboard(Context ctx, String text) {
        try {
            ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null) {
                return false;
            }
            cm.setPrimaryClip(ClipData.newPlainText("Agnostr", text == null ? "" : text));
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private String resolveDeviceName(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1) {
            try {
                String name = Settings.Global.getString(
                    ctx.getContentResolver(),
                    Settings.Global.DEVICE_NAME
                );
                if (!TextUtils.isEmpty(name)) {
                    return name.trim();
                }
            } catch (Exception ignored) {
                // Fall back to model
            }
        }
        String model = resolveDeviceModel();
        return TextUtils.isEmpty(model) ? "Android Device" : model;
    }

    private String resolveDeviceModel() {
        String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        if (model.isEmpty()) {
            return manufacturer.isEmpty() ? "Android" : manufacturer;
        }
        if (!manufacturer.isEmpty()
            && !model.toLowerCase(java.util.Locale.ROOT)
                .startsWith(manufacturer.toLowerCase(java.util.Locale.ROOT))) {
            return manufacturer + " " + model;
        }
        return model;
    }

    private int[] getRealDisplayDimensions(Context ctx) {
        WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
        if (wm != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Rect bounds = wm.getCurrentWindowMetrics().getBounds();
                if (bounds.width() > 0 && bounds.height() > 0) {
                    return new int[] { bounds.width(), bounds.height() };
                }
            } else {
                int[] legacy = getLegacyRealDisplayDimensions(wm);
                if (legacy[0] > 0 && legacy[1] > 0) {
                    return legacy;
                }
            }
        }
        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        return new int[] { Math.max(1, dm.widthPixels), Math.max(1, dm.heightPixels) };
    }

    @SuppressWarnings("deprecation")
    private int[] getLegacyRealDisplayDimensions(WindowManager wm) {
        DisplayMetrics real = new DisplayMetrics();
        if (wm.getDefaultDisplay() != null) {
            wm.getDefaultDisplay().getRealMetrics(real);
        }
        return new int[] { real.widthPixels, real.heightPixels };
    }
}
