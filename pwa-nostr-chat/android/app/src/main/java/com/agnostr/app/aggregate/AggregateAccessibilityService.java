package com.agnostr.app.aggregate;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.json.JSONObject;

/**
 * Accessibility service that injects touch gestures, scroll swipes, global navigation,
 * and focused-input text/key edits for authorized Agnostr Aggregate host sessions.
 */
public class AggregateAccessibilityService extends AccessibilityService {
    private static final float DRAG_DISTANCE_PX = 24f;
    private static final long LONG_PRESS_THRESHOLD_MS = 450L;
    private static final long TAP_DURATION_MS = 50L;
    private static final int MAX_DRAG_SAMPLES = 24;
    private static final float DRAG_SAMPLE_MIN_STEP_PX = 6f;

    private static volatile AggregateAccessibilityService activeInstance;

    private final Object pointerLock = new Object();
    private boolean pointerDown = false;
    private int downButton = 0;
    private float downX = 0f;
    private float downY = 0f;
    private float lastX = -1f;
    private float lastY = -1f;
    private long downTimeMs = 0L;
    private final List<float[]> dragPoints = new ArrayList<>();

    public static AggregateAccessibilityService getInstance() {
        return activeInstance;
    }

    public static boolean isEnabled(Context context) {
        if (activeInstance != null) {
            return true;
        }
        if (context == null) {
            return false;
        }
        try {
            int enabled = Settings.Secure.getInt(
                context.getContentResolver(),
                Settings.Secure.ACCESSIBILITY_ENABLED,
                0
            );
            if (enabled != 1) {
                return false;
            }
            String settingValue = Settings.Secure.getString(
                context.getContentResolver(),
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
            );
            if (TextUtils.isEmpty(settingValue)) {
                return false;
            }
            ComponentName expected = new ComponentName(context, AggregateAccessibilityService.class);
            String flattened = expected.flattenToString();
            String shortFlattened = expected.flattenToShortString();
            TextUtils.SimpleStringSplitter splitter = new TextUtils.SimpleStringSplitter(':');
            splitter.setString(settingValue);
            while (splitter.hasNext()) {
                String entry = splitter.next();
                if (flattened.equalsIgnoreCase(entry) || shortFlattened.equalsIgnoreCase(entry)) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            // Fall through to false
        }
        return false;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        activeInstance = this;
        AggregateHostService.notifyAccessibilityChanged(true);
    }

    @Override
    public boolean onUnbind(Intent intent) {
        if (activeInstance == this) {
            activeInstance = null;
        }
        AggregateHostService.notifyAccessibilityChanged(false);
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        AggregateHostService.notifyAccessibilityChanged(false);
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // Input injection is event-driven from authorized control messages.
    }

    @Override
    public void onInterrupt() {
        synchronized (pointerLock) {
            pointerDown = false;
            dragPoints.clear();
        }
    }

    public boolean handleControlMessage(JSONObject msg) {
        if (msg == null) {
            return false;
        }
        String type = msg.optString("t", "");
        if (type.isEmpty()) {
            return false;
        }
        switch (type) {
            case "mm":
                return handlePointerMove(msg.optDouble("x", 0.5), msg.optDouble("y", 0.5));
            case "md":
                return handlePointerDown(
                    msg.optInt("b", 0),
                    msg.optDouble("x", 0.5),
                    msg.optDouble("y", 0.5)
                );
            case "mu":
                return handlePointerUp(
                    msg.optInt("b", 0),
                    msg.optDouble("x", 0.5),
                    msg.optDouble("y", 0.5)
                );
            case "mw":
                return handleScroll(msg.optDouble("dx", 0.0), msg.optDouble("dy", 0.0));
            case "txt":
                return insertTextIntoFocused(msg.optString("text", ""));
            case "kd":
                return handleKeyDown(
                    msg.optString("key", ""),
                    msg.optString("code", ""),
                    msg.optBoolean("ctrl", false),
                    msg.optBoolean("alt", false),
                    msg.optBoolean("meta", false)
                );
            case "ku":
                return true;
            case "combo":
                return handleCombo(msg.optString("name", ""));
            default:
                return false;
        }
    }

    private int[] getDisplaySize() {
        WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        if (wm != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Rect bounds = wm.getCurrentWindowMetrics().getBounds();
                if (bounds.width() > 0 && bounds.height() > 0) {
                    return new int[] { bounds.width(), bounds.height() };
                }
            } else {
                int[] legacy = getLegacyRealDisplaySize(wm);
                if (legacy[0] > 0 && legacy[1] > 0) {
                    return legacy;
                }
            }
        }
        DisplayMetrics dm = getResources().getDisplayMetrics();
        return new int[] { Math.max(1, dm.widthPixels), Math.max(1, dm.heightPixels) };
    }

    @SuppressWarnings("deprecation")
    private int[] getLegacyRealDisplaySize(WindowManager wm) {
        DisplayMetrics dm = new DisplayMetrics();
        if (wm.getDefaultDisplay() != null) {
            wm.getDefaultDisplay().getRealMetrics(dm);
        }
        return new int[] { dm.widthPixels, dm.heightPixels };
    }

    private float clampCoord(double norm, int maxDim) {
        double clamped = Math.max(0.0, Math.min(1.0, Double.isFinite(norm) ? norm : 0.5));
        float px = (float) (clamped * Math.max(1, maxDim - 1));
        return Math.max(1f, Math.min(Math.max(1f, maxDim - 2f), px));
    }

    private boolean handlePointerMove(double xNorm, double yNorm) {
        int[] dims = getDisplaySize();
        float px = clampCoord(xNorm, dims[0]);
        float py = clampCoord(yNorm, dims[1]);
        synchronized (pointerLock) {
            lastX = px;
            lastY = py;
            if (pointerDown && downButton == 0) {
                float[] prev = dragPoints.isEmpty() ? null : dragPoints.get(dragPoints.size() - 1);
                if (prev == null || Math.hypot(px - prev[0], py - prev[1]) >= DRAG_SAMPLE_MIN_STEP_PX) {
                    if (dragPoints.size() >= MAX_DRAG_SAMPLES) {
                        // Keep anchor point at index 0 and compact intermediate samples
                        dragPoints.remove(1);
                    }
                    dragPoints.add(new float[] { px, py });
                }
            }
        }
        return true;
    }

    private boolean handlePointerDown(int button, double xNorm, double yNorm) {
        int[] dims = getDisplaySize();
        float px = clampCoord(xNorm, dims[0]);
        float py = clampCoord(yNorm, dims[1]);

        synchronized (pointerLock) {
            lastX = px;
            lastY = py;
        }

        // Right-click -> Android Back; Middle-click -> Android Home
        if (button == 2) {
            return performGlobalAction(GLOBAL_ACTION_BACK);
        }
        if (button == 1) {
            return performGlobalAction(GLOBAL_ACTION_HOME);
        }

        synchronized (pointerLock) {
            pointerDown = true;
            downButton = button;
            downX = px;
            downY = py;
            downTimeMs = SystemClock.uptimeMillis();
            dragPoints.clear();
            dragPoints.add(new float[] { px, py });
        }
        return true;
    }

    private boolean handlePointerUp(int button, double xNorm, double yNorm) {
        if (button == 2 || button == 1) {
            return true;
        }
        int[] dims = getDisplaySize();
        float endX = clampCoord(xNorm, dims[0]);
        float endY = clampCoord(yNorm, dims[1]);

        float startX;
        float startY;
        long heldMs;
        List<float[]> pointsCopy;

        synchronized (pointerLock) {
            lastX = endX;
            lastY = endY;
            if (!pointerDown || downButton != 0) {
                pointerDown = false;
                dragPoints.clear();
                return true;
            }
            startX = downX;
            startY = downY;
            heldMs = Math.max(0L, SystemClock.uptimeMillis() - downTimeMs);
            pointsCopy = new ArrayList<>(dragPoints);
            pointerDown = false;
            dragPoints.clear();
        }

        double dist = Math.hypot(endX - startX, endY - startY);
        if (dist >= DRAG_DISTANCE_PX) {
            Path path = new Path();
            path.moveTo(startX, startY);
            for (int i = 1; i < pointsCopy.size(); i++) {
                float[] pt = pointsCopy.get(i);
                path.lineTo(pt[0], pt[1]);
            }
            path.lineTo(endX, endY);
            long dragDuration = Math.max(120L, Math.min(480L, heldMs > 0L ? heldMs : 220L));
            return dispatchSingleStroke(path, dragDuration);
        }

        if (heldMs >= LONG_PRESS_THRESHOLD_MS) {
            Path path = new Path();
            path.moveTo(startX, startY);
            long holdDuration = Math.max(560L, Math.min(1200L, heldMs));
            return dispatchSingleStroke(path, holdDuration);
        }

        Path tapPath = new Path();
        tapPath.moveTo(endX, endY);
        return dispatchSingleStroke(tapPath, TAP_DURATION_MS);
    }

    private boolean handleScroll(double dx, double dy) {
        if (!Double.isFinite(dx)) dx = 0.0;
        if (!Double.isFinite(dy)) dy = 0.0;
        if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
            return true;
        }

        int[] dims = getDisplaySize();
        float w = dims[0];
        float h = dims[1];
        float marginX = Math.min(36f, w * 0.08f);
        float marginY = Math.min(64f, h * 0.08f);

        float anchorX;
        float anchorY;
        synchronized (pointerLock) {
            anchorX = (lastX >= marginX && lastX <= w - marginX) ? lastX : (w * 0.5f);
            anchorY = (lastY >= marginY && lastY <= h - marginY) ? lastY : (h * 0.5f);
        }

        // Wheel positive dy scrolls downward -> finger swipes upward (-dy)
        float scale = Math.min(w, h) * 0.0028f;
        float rawSwipeX = (float) (-dx * scale);
        float rawSwipeY = (float) (-dy * scale);
        float mag = (float) Math.hypot(rawSwipeX, rawSwipeY);
        float minSwipe = Math.min(w, h) * 0.14f;
        float maxSwipe = Math.min(w, h) * 0.42f;
        if (mag > 0f) {
            float targetMag = Math.max(minSwipe, Math.min(maxSwipe, mag));
            float factor = targetMag / mag;
            rawSwipeX *= factor;
            rawSwipeY *= factor;
        }

        float startX = Math.max(marginX, Math.min(w - marginX, anchorX - rawSwipeX * 0.35f));
        float startY = Math.max(marginY, Math.min(h - marginY, anchorY - rawSwipeY * 0.35f));
        float endX = Math.max(marginX, Math.min(w - marginX, startX + rawSwipeX));
        float endY = Math.max(marginY, Math.min(h - marginY, startY + rawSwipeY));

        if (Math.hypot(endX - startX, endY - startY) < 4f) {
            return true;
        }

        Path path = new Path();
        path.moveTo(startX, startY);
        path.lineTo(endX, endY);
        return dispatchSingleStroke(path, 150L);
    }

    private boolean dispatchSingleStroke(Path path, long durationMs) {
        try {
            GestureDescription.StrokeDescription stroke =
                new GestureDescription.StrokeDescription(path, 0L, Math.max(16L, durationMs));
            GestureDescription gesture = new GestureDescription.Builder()
                .addStroke(stroke)
                .build();
            return dispatchGesture(gesture, null, null);
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean handleKeyDown(String key, String code, boolean ctrl, boolean alt, boolean meta) {
        String lowerKey = key == null ? "" : key.toLowerCase(Locale.ROOT);
        String lowerCode = code == null ? "" : code.toLowerCase(Locale.ROOT);

        // Chorded shortcuts
        if (alt && ("tab".equals(lowerKey) || "tab".equals(lowerCode))) {
            return performGlobalAction(GLOBAL_ACTION_RECENTS);
        }
        if (meta && (" ".equals(key) || "space".equals(lowerCode))) {
            return performGlobalAction(GLOBAL_ACTION_HOME);
        }
        if (ctrl || meta) {
            if ("c".equals(lowerKey) || "keyc".equals(lowerCode)) {
                return performFocusedAction(AccessibilityNodeInfo.ACTION_COPY);
            }
            if ("v".equals(lowerKey) || "keyv".equals(lowerCode)) {
                return performFocusedAction(AccessibilityNodeInfo.ACTION_PASTE);
            }
            if ("x".equals(lowerKey) || "keyx".equals(lowerCode)) {
                return performFocusedAction(AccessibilityNodeInfo.ACTION_CUT);
            }
            if ("a".equals(lowerKey) || "keya".equals(lowerCode)) {
                return selectAllInFocused();
            }
        }

        // Special non-printable keys
        if ("backspace".equals(lowerKey) || "backspace".equals(lowerCode)) {
            return deleteBackwardInFocused();
        }
        if ("enter".equals(lowerKey) || "enter".equals(lowerCode) || "numpadenter".equals(lowerCode)) {
            return triggerEnterInFocused();
        }
        if ("escape".equals(lowerKey) || "esc".equals(lowerKey) || "escape".equals(lowerCode)
            || "browserback".equals(lowerKey) || "android-back".equals(lowerKey)) {
            return performGlobalAction(GLOBAL_ACTION_BACK);
        }
        if ("home".equals(lowerKey) || "meta".equals(lowerKey) || "os".equals(lowerKey)
            || "android-home".equals(lowerKey)) {
            return performGlobalAction(GLOBAL_ACTION_HOME);
        }
        if ("android-recents".equals(lowerKey)) {
            return performGlobalAction(GLOBAL_ACTION_RECENTS);
        }

        // Printable unchorded character
        if (!ctrl && !alt && !meta && key != null && key.length() == 1) {
            char ch = key.charAt(0);
            if (!Character.isISOControl(ch)) {
                return insertTextIntoFocused(key);
            }
        }
        return false;
    }

    private boolean handleCombo(String name) {
        if (name == null) {
            return false;
        }
        switch (name.toLowerCase(Locale.ROOT)) {
            case "esc":
            case "android-back":
                return performGlobalAction(GLOBAL_ACTION_BACK);
            case "cmd-space":
            case "android-home":
                return performGlobalAction(GLOBAL_ACTION_HOME);
            case "alt-tab":
            case "android-recents":
                return performGlobalAction(GLOBAL_ACTION_RECENTS);
            case "ctrl-c":
                return performFocusedAction(AccessibilityNodeInfo.ACTION_COPY);
            case "ctrl-v":
                return performFocusedAction(AccessibilityNodeInfo.ACTION_PASTE);
            case "ctrl-alt-del":
                return performGlobalAction(GLOBAL_ACTION_POWER_DIALOG)
                    || performGlobalAction(GLOBAL_ACTION_RECENTS);
            default:
                return false;
        }
    }

    private AccessibilityNodeInfo findEditableFocus() {
        AccessibilityNodeInfo focused = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focused != null) {
            if (focused.isEditable() || focused.isFocusable()) {
                return focused;
            }
            safeRecycle(focused);
        }
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) {
            return null;
        }
        AccessibilityNodeInfo match = findEditableRecursive(root);
        if (match != root) {
            safeRecycle(root);
        }
        return match;
    }

    private AccessibilityNodeInfo findEditableRecursive(AccessibilityNodeInfo node) {
        if (node == null) {
            return null;
        }
        if (node.isFocused() && node.isEditable()) {
            return node;
        }
        int childCount = node.getChildCount();
        for (int i = 0; i < childCount; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) {
                continue;
            }
            AccessibilityNodeInfo found = findEditableRecursive(child);
            if (found != null) {
                if (found != child) {
                    safeRecycle(child);
                }
                return found;
            }
            safeRecycle(child);
        }
        return null;
    }

    private String getRealNodeText(AccessibilityNodeInfo node) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText()) {
            return "";
        }
        CharSequence cs = node.getText();
        return cs == null ? "" : cs.toString();
    }

    private boolean insertTextIntoFocused(String textToInsert) {
        if (textToInsert == null || textToInsert.isEmpty()) {
            return true;
        }
        AccessibilityNodeInfo node = findEditableFocus();
        if (node == null) {
            return false;
        }
        try {
            String current = getRealNodeText(node);
            int selStart = node.getTextSelectionStart();
            int selEnd = node.getTextSelectionEnd();
            if (selStart < 0 || selEnd < 0 || selStart > current.length() || selEnd > current.length()) {
                selStart = current.length();
                selEnd = current.length();
            }
            int from = Math.min(selStart, selEnd);
            int to = Math.max(selStart, selEnd);
            String updated = current.substring(0, from) + textToInsert + current.substring(to);
            int nextCursor = from + textToInsert.length();

            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, updated);
            boolean setOk = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            if (setOk) {
                setNodeSelection(node, nextCursor, nextCursor);
                return true;
            }

            // Fallback via clipboard + ACTION_PASTE for custom editors/WebViews
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("Agnostr", textToInsert));
                return node.performAction(AccessibilityNodeInfo.ACTION_PASTE);
            }
            return false;
        } finally {
            safeRecycle(node);
        }
    }

    private boolean deleteBackwardInFocused() {
        AccessibilityNodeInfo node = findEditableFocus();
        if (node == null) {
            return false;
        }
        try {
            String current = getRealNodeText(node);
            if (current.isEmpty()) {
                return true;
            }
            int selStart = node.getTextSelectionStart();
            int selEnd = node.getTextSelectionEnd();
            if (selStart < 0 || selEnd < 0 || selStart > current.length() || selEnd > current.length()) {
                selStart = current.length();
                selEnd = current.length();
            }
            int from = Math.min(selStart, selEnd);
            int to = Math.max(selStart, selEnd);
            if (from == to) {
                if (from == 0) {
                    return true;
                }
                // Handle UTF-16 surrogate pairs cleanly
                int prevCodePoint = Character.codePointBefore(current, from);
                from -= Character.charCount(prevCodePoint);
            }
            String updated = current.substring(0, from) + current.substring(to);
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, updated);
            boolean setOk = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            if (setOk) {
                setNodeSelection(node, from, from);
            }
            return setOk;
        } finally {
            safeRecycle(node);
        }
    }

    private boolean triggerEnterInFocused() {
        AccessibilityNodeInfo node = findEditableFocus();
        if (node == null) {
            return false;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                boolean imeOk = node.performAction(
                    AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId()
                );
                if (imeOk) {
                    return true;
                }
            }
        } finally {
            safeRecycle(node);
        }
        return insertTextIntoFocused("\n");
    }

    private boolean performFocusedAction(int actionId) {
        AccessibilityNodeInfo node = findEditableFocus();
        if (node == null) {
            return false;
        }
        try {
            return node.performAction(actionId);
        } finally {
            safeRecycle(node);
        }
    }

    private boolean selectAllInFocused() {
        AccessibilityNodeInfo node = findEditableFocus();
        if (node == null) {
            return false;
        }
        try {
            int len = getRealNodeText(node).length();
            return setNodeSelection(node, 0, len);
        } finally {
            safeRecycle(node);
        }
    }

    private boolean setNodeSelection(AccessibilityNodeInfo node, int start, int end) {
        Bundle args = new Bundle();
        args.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start);
        args.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, end);
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args);
    }

    @SuppressWarnings("deprecation")
    private void safeRecycle(AccessibilityNodeInfo node) {
        if (node != null && Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            try {
                node.recycle();
            } catch (Exception ignored) {
                // Ignore recycle errors
            }
        }
    }
}
