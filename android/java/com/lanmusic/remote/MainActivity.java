package com.lanmusic.remote;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.text.TextUtils;
import android.util.StateSet;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends Activity {
    private static final int COLOR_BG = 0xFF111214;
    private static final int COLOR_CARD = 0xFF1B1D21;
    private static final int COLOR_CARD_STROKE = 0xFF2B2F34;
    private static final int COLOR_INPUT = 0xFF1B1D21;
    private static final int COLOR_LINE = 0xFF363B42;
    private static final int COLOR_FG = 0xFFF5F6F7;
    private static final int COLOR_HINT = 0xFF858C94;
    private static final int COLOR_ACCENT = 0xFF1ED760;
    private static final int COLOR_ACCENT_INK = 0xFF06210F;
    private static final int COLOR_WARN_BG = 0xFF3B2D12;
    private static final int COLOR_WARN_FG = 0xFFFFD58A;
    private static final int COLOR_ERROR_BG = 0xFF3A1B1D;
    private static final int COLOR_ERROR_FG = 0xFFFFA3A7;

    private static final String PREFS = "cfg";
    private static final String KEY_HISTORY = "history_v1";
    private static final String KEY_OLD_BASE = "base";
    private static final int MAX_HISTORY = 20;

    private static final String NOTICE_NETWORK = "network";
    private static final String NOTICE_ERROR = "error";

    private static final String UPDATE_API_URL = "https://api.github.com/repos/iranolly/lan-music-remote/releases?per_page=30";
    private static final String UPDATE_RELEASES_URL = "https://github.com/iranolly/lan-music-remote/releases";
    private static final String UPDATE_APK_FILE = "update.apk";
    private static final long UPDATE_CHECK_COOLDOWN_MS = 10 * 60 * 1000L;
    private static final long UPDATE_RETRY_COOLDOWN_MS = 60 * 1000L;
    private static final int UPDATE_IDLE = 0;
    private static final int UPDATE_DOWNLOADING = 1;
    private static final int UPDATE_ERROR = 2;

    private static final String TV_BACK_JS =
            "(function(){try{return !!(window.__lanMusicHandleBack&&window.__lanMusicHandleBack());}catch(e){return false;}})()";

    private static final String HOOK_FETCH_JS =
            "(function(){" +
            "if(window.__lanMusicNativeHooked)return;" +
            "window.__lanMusicNativeHooked=true;" +
            "var orig=window.fetch.bind(window);" +
            "window.fetch=function(input,init){" +
              "var code='';var reqUrl='';" +
              "try{" +
                "reqUrl=(typeof input==='string')?input:((input&&input.url)||'');" +
                "if(init&&typeof init.body==='string'&&/\\/api\\/pair(?:\\?|$)/.test(reqUrl)){" +
                  "var body=JSON.parse(init.body);" +
                  "if(body&&typeof body.code==='string')code=body.code.trim();" +
                "}" +
              "}catch(e){}" +
              "var p=orig(input,init);" +
              "if(!code)return p;" +
              "return p.then(function(res){" +
                "try{" +
                  "if(res&&(/\\/api\\/pair(?:\\?|$)/.test(res.url||'')||/\\/api\\/pair(?:\\?|$)/.test(reqUrl))){" +
                    "res.clone().json().then(function(j){" +
                      "if(!window.LanMusicNative)return;" +
                      "if(j&&j.ok)window.LanMusicNative.pairSucceeded(code);" +
                      "else if(j)window.LanMusicNative.pairRejected(code,res.status||0,j.error||'');" +
                    "}).catch(function(){});" +
                  "}" +
                "}catch(e){}" +
                "return res;" +
              "});" +
            "};" +
            "})();";

    private SharedPreferences sp;
    private Handler mainHandler;
    private ExecutorService netExec;
    private ConnectivityManager cm;
    private ConnectivityManager.NetworkCallback netCallback;
    private boolean netCallbackRegistered;
    private boolean destroyed;

    private final List<Conn> conns = new ArrayList<>();
    private NetInfo currentNet = new NetInfo("none", "未连接网络");
    private String lastKnownNetKey = "none";
    private boolean netCheckPosted;
    private boolean tvMode;
    private Button loadingCancelButton;

    private enum Screen { HOME, LOADING, WEB }
    private Screen screen = Screen.HOME;
    private WebView web;
    private View webLoadingOverlay;
    private boolean webFailed;
    private String activeBase;
    private String sessionNetKey;
    private int connectSeq;

    private EditText addressInput;
    private GradientDrawable addressInputBg;
    private TextView noticeView;
    private TextView networkLine;
    private LinearLayout historyBox;

    private FrameLayout updateSlot;
    private UpdateInfo updateInfo;
    private boolean updateDismissed;
    private boolean updateDownloading;
    private boolean updateCheckRunning;
    private boolean updateCheckFailed;
    private long lastUpdateCheckAt;
    private boolean waitingInstallPermission;
    private int updateState = UPDATE_IDLE;
    private int updateProgress;
    private String updateError = "";

    private static class Conn {
        String base;
        String networkKey;
        String networkLabel;
        long lastUsed;
        String pairCode;

        Conn() {
            networkKey = "";
            networkLabel = "";
            pairCode = "";
        }
    }

    private static class NetInfo {
        final String key;
        final String label;

        NetInfo(String key, String label) {
            this.key = key;
            this.label = label;
        }
    }

    private static class CheckResult {
        boolean ok;
        String base;
        String notice;

        CheckResult(boolean ok, String base, String notice) {
            this.ok = ok;
            this.base = base;
            this.notice = notice;
        }
    }

    private static class UpdateInfo {
        String latestVersion = "";
        String apkUrl = "";
        long size = 0;
        String sha256 = "";
    }

    private static class UpdateCheckOutcome {
        final boolean ok;
        final UpdateInfo info;

        UpdateCheckOutcome(boolean ok, UpdateInfo info) {
            this.ok = ok;
            this.info = info;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        mainHandler = new Handler(Looper.getMainLooper());
        netExec = Executors.newCachedThreadPool();
        sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        tvMode = detectTvMode();
        styleWindow();

        currentNet = readNetwork();
        lastKnownNetKey = currentNet.key;
        loadConns();
        registerNetCallback();
        initialRoute();
        maybeStartUpdateCheck();
    }

    private void styleWindow() {
        Window w = getWindow();
        if (tvMode) {
            // 电视上全屏并保持亮屏，避免遥控操作时被系统休眠打断。
            w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON | WindowManager.LayoutParams.FLAG_FULLSCREEN);
            View decor = w.getDecorView();
            decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
            return;
        }
        w.setStatusBarColor(COLOR_BG);
        w.setNavigationBarColor(COLOR_BG);
        View decor = w.getDecorView();
        decor.setSystemUiVisibility(0);
    }

    private boolean detectTvMode() {
        try {
            UiModeManager ui = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
            if (ui != null && ui.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION) return true;
        } catch (Exception ignored) { }
        try {
            PackageManager pm = getPackageManager();
            if (pm != null && (!pm.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN)
                    || pm.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
                    || pm.hasSystemFeature(PackageManager.FEATURE_TELEVISION))) return true;
        } catch (Exception ignored) { }
        return false;
    }

    @Override
    protected void onResume() {
        super.onResume();
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                resumeUpdateAfterPermission();
                maybeStartUpdateCheck();
                scheduleNetworkCheck(120);
            }
        }, 120);
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        connectSeq++;
        if (netCallbackRegistered && cm != null && netCallback != null) {
            try { cm.unregisterNetworkCallback(netCallback); } catch (Exception ignored) { }
        }
        mainHandler.removeCallbacksAndMessages(null);
        clearWeb();
        if (netExec != null) netExec.shutdownNow();
        super.onDestroy();
    }

    // ---------------- initial route / home ----------------

    private void initialRoute() {
        if (conns.isEmpty()) {
            showHomeView("", "", "", false);
            return;
        }
        Conn latest = conns.get(0);
        if ("none".equals(currentNet.key)) {
            showHomeView(hostPort(latest.base), NOTICE_NETWORK,
                    "未连接网络\n请先连接 Wi-Fi 或热点", false);
            return;
        }
        if (!TextUtils.equals(latest.networkKey, currentNet.key)) {
            showHomeView(hostPort(latest.base), NOTICE_NETWORK,
                    "网络已变化\n请确认电脑地址", true);
            return;
        }
        startConnect(latest.base);
    }

    private void showHomeView(String input, String noticeKind, String noticeText, boolean selectAll) {
        screen = Screen.HOME;
        connectSeq++;
        activeBase = null;
        sessionNetKey = null;
        hideSoftKeyboard();
        clearWeb();

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(COLOR_BG);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        root.setPadding(pad, dp(24), pad, dp(30));
        scroll.addView(root, new ScrollView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("音乐遥控");
        title.setTextColor(COLOR_FG);
        title.setTextSize(26);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title, matchWrap());

        networkLine = new TextView(this);
        networkLine.setText("当前网络：" + currentNet.label);
        networkLine.setTextColor(COLOR_HINT);
        networkLine.setTextSize(12);
        LinearLayout.LayoutParams netLp = matchWrap();
        netLp.topMargin = dp(8);
        root.addView(networkLine, netLp);

        noticeView = new TextView(this);
        noticeView.setTextSize(14);
        noticeView.setLineSpacing(0, 1.18f);
        noticeView.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams noticeLp = matchWrap();
        noticeLp.topMargin = dp(16);
        root.addView(noticeView, noticeLp);
        applyNotice(noticeKind, noticeText);

        TextView inputLabel = new TextView(this);
        inputLabel.setText("电脑地址");
        inputLabel.setTextColor(0xFFD2D7DC);
        inputLabel.setTextSize(13);
        LinearLayout.LayoutParams labelLp = matchWrap();
        labelLp.topMargin = dp(22);
        root.addView(inputLabel, labelLp);

        addressInput = new EditText(this);
        addressInput.setHint("192.168.0.32:8787");
        addressInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressInput.setImeOptions(EditorInfo.IME_ACTION_DONE);
        addressInput.setSingleLine(true);
        addressInput.setTextColor(COLOR_FG);
        addressInput.setHintTextColor(0xFF737A82);
        addressInput.setTextSize(16);
        addressInput.setPadding(dp(14), dp(12), dp(14), dp(12));
        addressInputBg = shapeStroke(COLOR_INPUT, COLOR_LINE, 12, 1);
        addressInput.setBackground(addressInputBg);
        addressInput.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override
            public void onFocusChange(View v, boolean hasFocus) {
                addressInputBg.setStroke(dp(hasFocus ? 2 : 1), hasFocus ? COLOR_ACCENT : COLOR_LINE);
            }
        });
        addressInput.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView v, int actionId, KeyEvent event) {
                if (actionId == EditorInfo.IME_ACTION_DONE
                        || (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN)) {
                    attemptConnectFromInput();
                    return true;
                }
                return false;
            }
        });
        if (input != null) addressInput.setText(input);
        LinearLayout.LayoutParams inputLp = matchWrap();
        inputLp.topMargin = dp(10);
        root.addView(addressInput, inputLp);

        Button connectBtn = makeButton("连接", true);
        if (tvMode) {
            // EditText 会吞掉上下方向键；电视上允许从地址框按向下键直接到“连接”。
            addressInput.setOnKeyListener(new View.OnKeyListener() {
                @Override
                public boolean onKey(View v, int keyCode, KeyEvent event) {
                    if (event == null || event.getAction() != KeyEvent.ACTION_DOWN) return false;
                    if (keyCode == KeyEvent.KEYCODE_DPAD_CENTER) {
                        showSoftKeyboard(addressInput);
                        return true;
                    }
                    if (keyCode == KeyEvent.KEYCODE_DPAD_DOWN) {
                        connectBtn.requestFocus();
                        return true;
                    }
                    if (keyCode == KeyEvent.KEYCODE_DPAD_UP) {
                        View up = v.focusSearch(View.FOCUS_UP);
                        if (up != null && up != v) up.requestFocus();
                        return true;
                    }
                    return false;
                }
            });
            // 电视上聚焦地址框不自动弹键盘，按确认键或点击才输入。
            addressInput.setShowSoftInputOnFocus(false);
            addressInput.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    showSoftKeyboard(addressInput);
                }
            });
        }
        connectBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                attemptConnectFromInput();
            }
        });
        LinearLayout.LayoutParams connectLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        connectLp.topMargin = dp(12);
        root.addView(connectBtn, connectLp);

        if (!conns.isEmpty()) {
            TextView historyTitle = new TextView(this);
            historyTitle.setText("历史连接");
            historyTitle.setTextColor(COLOR_FG);
            historyTitle.setTextSize(17);
            historyTitle.setTypeface(Typeface.DEFAULT_BOLD);
            LinearLayout.LayoutParams historyLp = matchWrap();
            historyLp.topMargin = dp(28);
            root.addView(historyTitle, historyLp);

            historyBox = new LinearLayout(this);
            historyBox.setOrientation(LinearLayout.VERTICAL);
            LinearLayout.LayoutParams boxLp = matchWrap();
            boxLp.topMargin = dp(10);
            root.addView(historyBox, boxLp);
            renderHistory();
        } else {
            historyBox = null;
        }

        setScreenWithUpdateSlot(scroll);
        if (tvMode) {
            final View target = selectHomeFocusTarget(selectAll, input, connectBtn, addressInput);
            scroll.post(new Runnable() {
                @Override
                public void run() {
                    if (!destroyed && screen == Screen.HOME && target != null) target.requestFocus();
                }
            });
        }
        if (selectAll && input != null && input.length() > 0) {
            addressInput.requestFocus();
            addressInput.setSelection(0, input.length());
        }
    }

    private View selectHomeFocusTarget(boolean selectAll, String input, View connectBtn, View addressInput) {
        if (!selectAll && input != null && input.trim().length() > 0 && connectBtn != null) return connectBtn;
        return addressInput;
    }

    private void applyNotice(String kind, String text) {
        if (noticeView == null) return;
        if (TextUtils.isEmpty(text)) {
            noticeView.setVisibility(View.GONE);
            return;
        }
        int bg;
        int fg;
        if (NOTICE_ERROR.equals(kind)) {
            bg = COLOR_ERROR_BG; fg = COLOR_ERROR_FG;
        } else {
            bg = COLOR_WARN_BG; fg = COLOR_WARN_FG;
        }
        noticeView.setText(text);
        noticeView.setTextColor(fg);
        noticeView.setBackground(shape(bg, 12));
        noticeView.setVisibility(View.VISIBLE);
    }

    private void renderHistory() {
        if (historyBox == null) return;
        historyBox.removeAllViews();
        if (conns.isEmpty()) return;
        for (int i = 0; i < conns.size(); i++) {
            final Conn c = conns.get(i);
            final boolean matched = isCurrentNetwork(c.networkKey);
            LinearLayout card = new LinearLayout(this);
            card.setOrientation(LinearLayout.HORIZONTAL);
            card.setGravity(Gravity.CENTER_VERTICAL);
            card.setPadding(dp(14), dp(12), dp(10), dp(12));
            card.setBackground(shapeStroke(COLOR_CARD, COLOR_CARD_STROKE, 14, 1));
            LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            if (i > 0) cardLp.topMargin = dp(10);
            if (i == 0) cardLp.topMargin = dp(2);

            LinearLayout info = new LinearLayout(this);
            info.setOrientation(LinearLayout.VERTICAL);
            info.setPadding(0, 0, dp(8), 0);
            LinearLayout.LayoutParams infoLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1);
            card.addView(info, infoLp);

            TextView addr = new TextView(this);
            addr.setText(hostPort(c.base));
            addr.setTextColor(COLOR_FG);
            addr.setTextSize(16);
            addr.setTypeface(Typeface.DEFAULT_BOLD);
            addr.setSingleLine(true);
            addr.setEllipsize(TextUtils.TruncateAt.END);
            info.addView(addr, matchWrap());

            TextView meta = new TextView(this);
            String netLabel = TextUtils.isEmpty(c.networkLabel) ? "未知网络" : c.networkLabel;
            meta.setText(netLabel + " · " + formatTime(c.lastUsed));
            meta.setTextColor(COLOR_HINT);
            meta.setTextSize(12);
            LinearLayout.LayoutParams metaLp = matchWrap();
            metaLp.topMargin = dp(4);
            info.addView(meta, metaLp);

            Button action = makeSmallButton(matched ? "连接" : "填入", matched);
            action.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    onHistoryAction(c, matched);
                }
            });
            LinearLayout.LayoutParams actionLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(36));
            card.addView(action, actionLp);

            TextView remove = new TextView(this);
            remove.setText("移除");
            remove.setTextColor(COLOR_HINT);
            remove.setTextSize(12);
            remove.setGravity(Gravity.CENTER);
            remove.setPadding(dp(8), dp(8), dp(4), dp(8));
            remove.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    removeConn(c.base);
                }
            });
            styleTextAction(remove, COLOR_HINT);
            LinearLayout.LayoutParams removeLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            removeLp.leftMargin = dp(4);
            card.addView(remove, removeLp);

            View.OnClickListener rowClick = new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    onHistoryAction(c, matched);
                }
            };
            info.setOnClickListener(rowClick);
            card.setOnClickListener(rowClick);
            historyBox.addView(card, cardLp);
        }
    }

    private void onHistoryAction(Conn c, boolean matched) {
        if (matched) {
            startConnect(c.base);
            return;
        }
        if (addressInput != null) {
            addressInput.setText(hostPort(c.base));
            addressInput.requestFocus();
            addressInput.setSelection(addressInput.length());
        }
        applyNotice("", "");
    }

    private void removeConn(String base) {
        for (int i = 0; i < conns.size(); i++) {
            if (TextUtils.equals(conns.get(i).base, base)) {
                conns.remove(i);
                break;
            }
        }
        saveConns();
        if (conns.isEmpty()) {
            String typed = addressInput == null ? "" : addressInput.getText().toString();
            showHomeView(typed, "", "", false);
        } else {
            renderHistory();
        }
        Toast.makeText(this, "已移除", Toast.LENGTH_SHORT).show();
    }

    private boolean isCurrentNetwork(String savedKey) {
        return !"none".equals(currentNet.key) && TextUtils.equals(savedKey, currentNet.key);
    }

    private void attemptConnectFromInput() {
        if (screen != Screen.HOME || addressInput == null) return;
        String raw = addressInput.getText().toString();
        String normalized = normalizeBase(raw);
        if (normalized == null) {
            applyNotice(NOTICE_ERROR, "地址格式不正确");
            addressInput.requestFocus();
            return;
        }
        currentNet = readNetwork();
        if ("none".equals(currentNet.key)) {
            if (networkLine != null) networkLine.setText("当前网络：" + currentNet.label);
            applyNotice(NOTICE_ERROR, "当前没有网络\n请先连接 Wi-Fi 或热点");
            return;
        }
        startConnect(normalized);
    }

    // ---------------- connecting / web ----------------

    private void startConnect(final String base) {
        currentNet = readNetwork();
        if ("none".equals(currentNet.key)) {
            String prev = "";
            if (latestConn() != null) prev = hostPort(latestConn().base);
            showHomeView(prev, NOTICE_NETWORK,
                    "未连接网络\n请先连接 Wi-Fi 或热点", false);
            return;
        }
        hideSoftKeyboard();
        screen = Screen.LOADING;
        connectSeq++;
        final int seq = connectSeq;
        sessionNetKey = currentNet.key;
        activeBase = base;
        clearWeb();
        showLoadingView(base);

        final String attemptNetKey = currentNet.key;
        netExec.submit(new Runnable() {
            @Override
            public void run() {
                final CheckResult result = healthCheck(base);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed || seq != connectSeq || screen != Screen.LOADING) return;
                        if (!result.ok) {
                            showHomeView(hostPort(result.base), NOTICE_ERROR, result.notice, false);
                            return;
                        }
                        currentNet = readNetwork();
                        if (!TextUtils.equals(currentNet.key, attemptNetKey)) {
                            showHomeView(hostPort(base), NOTICE_NETWORK,
                                    "网络已变化\n请确认电脑地址", true);
                            return;
                        }
                        onConnectSuccess(base);
                    }
                });
            }
        });
    }

    private CheckResult healthCheck(String base) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(base + "/");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(4000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("Connection", "close");
            int code = conn.getResponseCode();
            if (code != 200) {
                if (code >= 500) {
                    return new CheckResult(false, base,
                            "电脑端异常（HTTP " + code + "）");
                }
                return new CheckResult(false, base,
                        "这里不是音乐遥控\n请检查地址和端口");
            }
            InputStream is = conn.getInputStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[2048];
            int total = 0;
            int n;
            while ((n = is.read(buf)) != -1 && total < 16384) {
                int take = Math.min(n, 16384 - total);
                bos.write(buf, 0, take);
                total += take;
                if (total >= 16384) break;
            }
            try { is.close(); } catch (Exception ignored) { }
            String body = new String(bos.toByteArray(), StandardCharsets.UTF_8);
            if (!body.contains("音乐遥控") && !body.contains("/app.js")) {
                return new CheckResult(false, base,
                        "这里不是音乐遥控\n请检查地址和端口");
            }
            return new CheckResult(true, base, "");
        } catch (SocketTimeoutException e) {
            return new CheckResult(false, base,
                    "连不上电脑\n请确认电脑端已启动，并在同一 Wi-Fi");
        } catch (ConnectException e) {
            return new CheckResult(false, base,
                    "连不上电脑\n请确认电脑端已启动，并在同一 Wi-Fi");
        } catch (UnknownHostException e) {
            return new CheckResult(false, base,
                    "找不到这个地址\n请检查地址是否正确");
        } catch (IOException e) {
            return new CheckResult(false, base,
                    "连不上电脑\n请确认电脑端已启动，并在同一 Wi-Fi");
        } catch (Exception e) {
            return new CheckResult(false, base,
                    "连接失败\n请检查地址是否正确");
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
    }

    private View buildLoadingContent(String base, final Runnable onCancel) {
        loadingCancelButton = null;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        int pad = dp(32);
        box.setPadding(pad, pad, pad, pad);

        ProgressBar spinner = new ProgressBar(this);
        spinner.setIndeterminate(true);
        if (spinner.getIndeterminateDrawable() != null) {
            spinner.getIndeterminateDrawable().setColorFilter(COLOR_ACCENT, PorterDuff.Mode.SRC_IN);
        }
        box.addView(spinner, new LinearLayout.LayoutParams(dp(44), dp(44)));

        TextView title = new TextView(this);
        title.setText("正在连接");
        title.setTextColor(COLOR_FG);
        title.setTextSize(20);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleLp = matchWrap();
        titleLp.topMargin = dp(18);
        box.addView(title, titleLp);

        TextView addr = new TextView(this);
        addr.setText(hostPort(base));
        addr.setTextColor(0xFFD2D7DC);
        addr.setTextSize(15);
        addr.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams addrLp = matchWrap();
        addrLp.topMargin = dp(8);
        box.addView(addr, addrLp);

        if (onCancel != null) {
            Button cancel = makeButton("取消", false);
            cancel.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    onCancel.run();
                }
            });
            loadingCancelButton = cancel;
            LinearLayout.LayoutParams cancelLp = new LinearLayout.LayoutParams(dp(132), dp(44));
            cancelLp.topMargin = dp(32);
            box.addView(cancel, cancelLp);
        }
        return box;
    }

    private void showLoadingView(String base) {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(COLOR_BG);
        View content = buildLoadingContent(base, new Runnable() {
            @Override
            public void run() {
                cancelLoading();
            }
        });
        root.addView(content, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        setScreenWithUpdateSlot(root);
        if (tvMode) {
            final Button cancel = loadingCancelButton;
            root.post(new Runnable() {
                @Override
                public void run() {
                    if (!destroyed && screen == Screen.LOADING && cancel != null) cancel.requestFocus();
                }
            });
        }
    }

    private void cancelLoading() {
        if (screen != Screen.LOADING) return;
        String prev = activeBase;
        screen = Screen.HOME;
        connectSeq++;
        activeBase = null;
        sessionNetKey = null;
        showHomeView(prev == null ? "" : hostPort(prev), "", "", false);
    }

    private void onConnectSuccess(String base) {
        Conn c = findConn(base);
        boolean isNew = c == null;
        if (isNew) {
            c = new Conn();
            c.base = base;
            conns.add(0, c);
        }
        c.networkKey = currentNet.key;
        c.networkLabel = currentNet.label;
        c.lastUsed = System.currentTimeMillis();
        if (c.pairCode == null) c.pairCode = "";
        sortAndTrimConns();
        saveConns();
        activeBase = base;
        sessionNetKey = currentNet.key;
        openWebView(base);
    }

    private void openWebView(String base) {
        screen = Screen.WEB;
        WebView w = new WebView(this);
        w.setFocusable(true);
        w.setFocusableInTouchMode(true);
        WebSettings s = w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false);
        w.setBackgroundColor(COLOR_BG);
        w.addJavascriptInterface(new NativeBridge(base), "LanMusicNative");
        w.setWebViewClient(new Client(base));
        web = w;
        webFailed = false;

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(COLOR_BG);
        root.addView(w, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        FrameLayout overlayRoot = new FrameLayout(this);
        overlayRoot.setBackgroundColor(COLOR_BG);
        View overlayContent = buildLoadingContent(base, null);
        overlayRoot.addView(overlayContent, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER));
        webLoadingOverlay = overlayRoot;
        root.addView(overlayRoot, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setScreenWithUpdateSlot(root);
        w.loadUrl(base + "/" + (tvMode ? "?tv=1" : ""));
    }

    private void revealWeb(WebView w) {
        if (webLoadingOverlay != null) {
            webLoadingOverlay.setVisibility(View.GONE);
            webLoadingOverlay = null;
        }
    }

    private void clearWeb() {
        WebView w = web;
        web = null;
        webLoadingOverlay = null;
        if (w == null) return;
        try { w.stopLoading(); } catch (Exception ignored) { }
        try {
            if (w.getParent() instanceof ViewGroup) ((ViewGroup) w.getParent()).removeView(w);
        } catch (Exception ignored) { }
        try { w.removeJavascriptInterface("LanMusicNative"); } catch (Exception ignored) { }
        try { w.setWebViewClient(new WebViewClient()); } catch (Exception ignored) { }
        try { w.destroy(); } catch (Exception ignored) { }
    }

    private class Client extends WebViewClient {
        private final String originBase;

        Client(String base) {
            originBase = base;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (view != web) return true;
            Uri uri = request == null ? null : request.getUrl();
            return uri == null || !isSameOrigin(originBase, uri);
        }

        @Override
        @SuppressWarnings("deprecation")
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            if (view != web) return true;
            return !isSameOrigin(originBase, Uri.parse(url));
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (view != web || screen != Screen.WEB) return;
            if (!isSameOrigin(originBase, Uri.parse(url))) return;
            if (!webFailed) revealWeb(view);
            if (tvMode) {
                view.requestFocus();
                mainHandler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed || screen != Screen.WEB || web != view) return;
                        try {
                            view.evaluateJavascript("(function(){try{if(window.__lanMusicTvFocus)window.__lanMusicTvFocus();}catch(e){}})()", null);
                        } catch (Exception ignored) { }
                    }
                }, 120);
            }
            try { view.evaluateJavascript(HOOK_FETCH_JS, null); } catch (Exception ignored) { }
            Conn c = findConn(originBase);
            if (c != null && c.pairCode != null && c.pairCode.matches("\\d{6}")) {
                try { view.evaluateJavascript(buildTryPairJs(c.pairCode), null); } catch (Exception ignored) { }
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view != web || screen != Screen.WEB) return;
            if (request != null && request.isForMainFrame()) {
                webFailed = true;
                failWeb(originBase,
                        "连不上电脑\n请确认电脑端已启动，并在同一 Wi-Fi");
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (view != web || screen != Screen.WEB) return;
            if (request != null && request.isForMainFrame() && response != null && response.getStatusCode() >= 400) {
                webFailed = true;
                failWeb(originBase,
                        "电脑端异常（HTTP " + response.getStatusCode() + "）");
            }
        }
    }

    private void failWeb(final String base, final String notice) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (destroyed || screen != Screen.WEB || !TextUtils.equals(base, activeBase)) return;
                screen = Screen.HOME;
                connectSeq++;
                showHomeView(hostPort(base), NOTICE_ERROR, notice, false);
            }
        });
    }

    private class NativeBridge {
        private final String bridgeBase;

        NativeBridge(String base) {
            bridgeBase = base;
        }

        @JavascriptInterface
        public void pairSucceeded(final String code) {
            if (code == null || !code.matches("\\d{6}")) return;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (destroyed || screen != Screen.WEB || !TextUtils.equals(bridgeBase, activeBase)) return;
                    Conn c = findConn(bridgeBase);
                    if (c == null) return;
                    if (!code.equals(c.pairCode)) {
                        c.pairCode = code;
                        saveConns();
                    }
                }
            });
        }

        @JavascriptInterface
        public void pairRejected(final String code, final int status, final String message) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (destroyed || screen != Screen.WEB || !TextUtils.equals(bridgeBase, activeBase)) return;
                    if (status == 401) {
                        Conn c = findConn(bridgeBase);
                        if (c != null && code != null && code.equals(c.pairCode)) {
                            c.pairCode = "";
                            saveConns();
                            if (web != null) {
                                String js = "(function(){var i=document.getElementById('code');" +
                                        "var e=document.getElementById('pairErr');" +
                                        "function apply(){" +
                                          "if(i&&i.value===" + JSONObject.quote(code) + ")i.value='';" +
                                          "if(e)e.textContent='配对码已变化';" +
                                        "}apply();setTimeout(apply,120);})();";
                                try { web.evaluateJavascript(js, null); } catch (Exception ignored) { }
                            }
                        }
                    } else if (status == 429) {
                        Toast.makeText(MainActivity.this,
                                TextUtils.isEmpty(message) ? "尝试次数过多" : message,
                                Toast.LENGTH_LONG).show();
                    }
                }
            });
        }
    }

    private String buildTryPairJs(String code) {
        String q = JSONObject.quote(code);
        return "(function(){" +
                "var code=" + q + ";" +
                "if(window.__lanMusicAutoCode===code)return;" +
                "window.__lanMusicAutoCode=code;" +
                "var tries=0;" +
                "var timer=setInterval(function(){" +
                  "tries++;" +
                  "var pair=document.getElementById('pair');" +
                  "var input=document.getElementById('code');" +
                  "var btn=document.getElementById('pairBtn');" +
                  "if(!pair||!input||!btn){if(tries>24)clearInterval(timer);return;}" +
                  "if(!pair.hidden){" +
                    "clearInterval(timer);" +
                    "if(input.value&&input.value!==code)return;" +
                    "input.value=code;" +
                    "btn.click();" +
                    "return;" +
                  "}" +
                  "if(tries>8)clearInterval(timer);" +
                "},250);" +
                "})();";
    }

    // ---------------- network environment ----------------

    private void registerNetCallback() {
        if (cm == null) return;
        netCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) { scheduleNetworkCheck(600); }

            @Override
            public void onLost(Network network) { scheduleNetworkCheck(600); }

            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) { scheduleNetworkCheck(600); }

            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties lp) { scheduleNetworkCheck(600); }
        };
        try {
            cm.registerDefaultNetworkCallback(netCallback);
            netCallbackRegistered = true;
        } catch (Exception ignored) { }
    }

    private void scheduleNetworkCheck(long delayMs) {
        if (destroyed || netCheckPosted) return;
        netCheckPosted = true;
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                netCheckPosted = false;
                handleNetworkUpdate();
            }
        }, delayMs);
    }

    private void handleNetworkUpdate() {
        if (destroyed) return;
        NetInfo now = readNetwork();
        currentNet = now;
        if (TextUtils.equals(now.key, lastKnownNetKey)) {
            if (screen == Screen.HOME && networkLine != null) {
                networkLine.setText("当前网络：" + now.label);
            }
            return;
        }
        lastKnownNetKey = now.key;
        if (updateCheckFailed) lastUpdateCheckAt = 0;
        maybeStartUpdateCheck();
        if (screen == Screen.WEB || screen == Screen.LOADING) {
            String base = activeBase;
            if (base != null && sessionNetKey != null && !TextUtils.equals(sessionNetKey, now.key)) {
                screen = Screen.HOME;
                connectSeq++;
                showHomeView(hostPort(base), NOTICE_NETWORK,
                        "网络已变化\n请确认电脑地址", true);
            }
        } else if (screen == Screen.HOME) {
            if (conns.isEmpty()) {
                if (networkLine != null) networkLine.setText("当前网络：" + now.label);
                renderHistory();
                return;
            }
            String typed = addressInput == null ? "" : addressInput.getText().toString();
            if (TextUtils.isEmpty(typed.trim())) typed = hostPort(conns.get(0).base);
            showHomeView(typed, NOTICE_NETWORK,
                    "网络已变化\n请确认电脑地址", true);
        }
    }

    private NetInfo readNetwork() {
        if (cm == null) return new NetInfo("none", "未连接网络");
        try {
            Network network = cm.getActiveNetwork();
            if (network == null) return new NetInfo("none", "未连接网络");
            NetworkCapabilities caps = cm.getNetworkCapabilities(network);
            if (caps == null) return new NetInfo("none", "未连接网络");
            LinkProperties lp = cm.getLinkProperties(network);

            boolean wifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
            boolean eth = caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
            boolean cell = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
            boolean vpn = caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN);

            List<String> transports = new ArrayList<>();
            if (wifi) transports.add("wifi");
            if (eth) transports.add("ethernet");
            if (cell) transports.add("cellular");
            if (vpn) transports.add("vpn");
            String transportKey = TextUtils.join("+", transports);
            if (transportKey.length() == 0) transportKey = "other";

            StringBuilder labelBuilder = new StringBuilder();
            if (wifi) labelBuilder.append("Wi-Fi");
            else if (eth) labelBuilder.append("有线网络");
            else if (cell) labelBuilder.append("移动网络");
            else if (vpn) labelBuilder.append("VPN 网络");
            else labelBuilder.append("当前网络");
            if (vpn && (wifi || eth || cell)) labelBuilder.append("（VPN）");

            Set<String> nets = new TreeSet<>();
            Set<String> gateways = new TreeSet<>();
            Set<String> dns = new TreeSet<>();
            boolean includeNetworks = !cell && !vpn;
            if (lp != null) {
                if (includeNetworks) {
                    for (LinkAddress la : lp.getLinkAddresses()) {
                        if (la == null) continue;
                        InetAddress addr = la.getAddress();
                        if (addr instanceof Inet4Address) {
                            String cidr = cidrOf(addr, la.getPrefixLength());
                            if (cidr != null) nets.add(cidr);
                        }
                    }
                }
                for (RouteInfo r : lp.getRoutes()) {
                    if (r == null || !r.isDefaultRoute()) continue;
                    InetAddress gw = r.getGateway();
                    if (gw instanceof Inet4Address && !gw.isAnyLocalAddress() && !gw.isLoopbackAddress()) {
                        gateways.add(gw.getHostAddress());
                    }
                }
                List<InetAddress> dnsList = lp.getDnsServers();
                if (dnsList != null) {
                    for (InetAddress d : dnsList) {
                        if (d instanceof Inet4Address) dns.add(d.getHostAddress());
                    }
                }
            }
            String gateway = gateways.isEmpty() ? "" : gateways.iterator().next();
            String subnet = nets.isEmpty() ? "" : nets.iterator().next();
            if (wifi || eth) {
                if (!gateway.isEmpty()) labelBuilder.append(" · ").append(gateway);
                else if (!subnet.isEmpty()) labelBuilder.append(" · ").append(subnet);
            }

            String key = transportKey + "|" + join(nets) + "|" + join(gateways) + "|" + join(dns);
            return new NetInfo(key, labelBuilder.toString());
        } catch (Exception e) {
            return new NetInfo("unknown", "当前网络");
        }
    }

    private static String join(Set<String> values) {
        StringBuilder sb = new StringBuilder();
        for (String v : values) {
            if (sb.length() > 0) sb.append(",");
            sb.append(v);
        }
        return sb.toString();
    }

    private static String cidrOf(InetAddress addr, int prefix) {
        if (prefix < 0 || prefix > 32) return null;
        byte[] b = addr.getAddress();
        if (b == null || b.length != 4) return null;
        int ip = ((b[0] & 0xff) << 24) | ((b[1] & 0xff) << 16) | ((b[2] & 0xff) << 8) | (b[3] & 0xff);
        int mask = prefix == 0 ? 0 : (0xffffffff << (32 - prefix));
        int net = ip & mask;
        return ((net >>> 24) & 0xff) + "." + ((net >>> 16) & 0xff) + "." + ((net >>> 8) & 0xff) + "." + (net & 0xff) + "/" + prefix;
    }

    // ---------------- persistence ----------------

    private void loadConns() {
        conns.clear();
        String raw = sp.getString(KEY_HISTORY, "");
        if (!TextUtils.isEmpty(raw)) {
            try {
                JSONArray arr = new JSONArray(raw);
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    String base = normalizeBase(o.optString("base", ""));
                    if (base == null) continue;
                    boolean dup = false;
                    for (Conn existing : conns) {
                        if (TextUtils.equals(existing.base, base)) { dup = true; break; }
                    }
                    if (dup) continue;
                    Conn c = new Conn();
                    c.base = base;
                    c.networkKey = o.optString("networkKey", "");
                    c.networkLabel = o.optString("networkLabel", "");
                    c.lastUsed = o.optLong("lastUsed", 0);
                    String code = o.optString("pairCode", "");
                    c.pairCode = code.matches("\\d{6}") ? code : "";
                    conns.add(c);
                }
            } catch (Exception ignored) { }
        }
        if (conns.isEmpty()) {
            String oldBase = normalizeBase(sp.getString(KEY_OLD_BASE, ""));
            if (oldBase != null) {
                Conn c = new Conn();
                c.base = oldBase;
                c.networkKey = currentNet.key;
                c.networkLabel = currentNet.label;
                c.lastUsed = System.currentTimeMillis();
                conns.add(c);
                saveConns();
                sp.edit().remove(KEY_OLD_BASE).apply();
            }
        }
        sortAndTrimConns();
    }

    private void saveConns() {
        try {
            JSONArray arr = new JSONArray();
            for (Conn c : conns) {
                JSONObject o = new JSONObject();
                o.put("base", c.base);
                o.put("networkKey", c.networkKey == null ? "" : c.networkKey);
                o.put("networkLabel", c.networkLabel == null ? "" : c.networkLabel);
                o.put("lastUsed", c.lastUsed);
                o.put("pairCode", c.pairCode == null ? "" : c.pairCode);
                arr.put(o);
            }
            sp.edit().putString(KEY_HISTORY, arr.toString()).apply();
        } catch (Exception ignored) { }
    }

    private void sortAndTrimConns() {
        Collections.sort(conns, new Comparator<Conn>() {
            @Override
            public int compare(Conn a, Conn b) {
                if (a.lastUsed == b.lastUsed) return 0;
                return a.lastUsed > b.lastUsed ? -1 : 1;
            }
        });
        while (conns.size() > MAX_HISTORY) conns.remove(conns.size() - 1);
    }

    private Conn findConn(String base) {
        if (base == null) return null;
        for (Conn c : conns) {
            if (TextUtils.equals(c.base, base)) return c;
        }
        return null;
    }

    private Conn latestConn() {
        return conns.isEmpty() ? null : conns.get(0);
    }

    // ---------------- update ----------------

    private void setScreenWithUpdateSlot(View content) {
        LinearLayout wrapper = new LinearLayout(this);
        wrapper.setOrientation(LinearLayout.VERTICAL);
        wrapper.setBackgroundColor(COLOR_BG);
        updateSlot = new FrameLayout(this);
        updateSlot.setVisibility(View.GONE);
        wrapper.addView(updateSlot, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        wrapper.addView(content, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(wrapper);
        renderUpdateBanner();
    }

    private void maybeStartUpdateCheck() {
        if (destroyed || updateCheckRunning || updateDownloading || updateInfo != null) return;
        long now = SystemClock.uptimeMillis();
        long cooldown = updateCheckFailed ? UPDATE_RETRY_COOLDOWN_MS : UPDATE_CHECK_COOLDOWN_MS;
        if (lastUpdateCheckAt > 0 && now - lastUpdateCheckAt < cooldown) return;
        startUpdateCheck();
    }

    private void startUpdateCheck() {
        final String current = currentVersionName();
        if (current.length() == 0) return;
        updateCheckRunning = true;
        lastUpdateCheckAt = SystemClock.uptimeMillis();
        netExec.submit(new Runnable() {
            @Override
            public void run() {
                final UpdateCheckOutcome outcome = fetchUpdateInfo(current);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        updateCheckRunning = false;
                        if (destroyed) return;
                        lastUpdateCheckAt = SystemClock.uptimeMillis();
                        updateCheckFailed = outcome == null || !outcome.ok;
                        if (outcome == null || outcome.info == null || updateInfo != null) return;
                        updateInfo = outcome.info;
                        updateDismissed = false;
                        updateState = UPDATE_IDLE;
                        updateError = "";
                        renderUpdateBanner();
                    }
                });
            }
        });
    }

    private String currentVersionName() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return pi == null || pi.versionName == null ? "" : pi.versionName.trim();
        } catch (Exception e) {
            return "";
        }
    }

    private UpdateCheckOutcome fetchUpdateInfo(String currentVersion) {
        UpdateCheckOutcome api = fetchUpdateFromApi(currentVersion);
        if (api.ok) return api;
        return fetchUpdateFromWeb(currentVersion);
    }

    private UpdateCheckOutcome fetchUpdateFromApi(String currentVersion) {
        if (parseVersion(currentVersion) == null) return new UpdateCheckOutcome(false, null);
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(UPDATE_API_URL).openConnection();
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", "LanMusicRemote-Android/" + currentVersion);
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            int code = conn.getResponseCode();
            if (code != 200) return new UpdateCheckOutcome(false, null);
            String body = readTextLimited(conn.getInputStream(), 512 * 1024);
            JSONArray releases = new JSONArray(body);
            UpdateInfo best = null;
            for (int r = 0; r < releases.length(); r++) {
                JSONObject release = releases.optJSONObject(r);
                if (release == null || release.optBoolean("draft", false)
                        || release.optBoolean("prerelease", false)) continue;
                String tag = release.optString("tag_name", "").trim();
                String latest = stripVersionPrefix(tag);
                if (parseVersion(latest) == null) continue;
                if (compareVersions(latest, currentVersion) <= 0) continue;
                if (best != null && compareVersions(latest, best.latestVersion) <= 0) continue;
                JSONArray assets = release.optJSONArray("assets");
                String expected = "lan-music-remote-" + latest + "-android.apk";
                JSONObject asset = null;
                if (assets != null) {
                    for (int i = 0; i < assets.length(); i++) {
                        JSONObject item = assets.optJSONObject(i);
                        if (item != null && expected.equals(item.optString("name", ""))) {
                            asset = item;
                            break;
                        }
                    }
                }
                if (asset == null) continue;
                String apkUrl = asset.optString("browser_download_url", "");
                if (!apkUrl.startsWith("https://")) continue;
                UpdateInfo info = new UpdateInfo();
                info.latestVersion = latest;
                info.apkUrl = apkUrl;
                info.size = asset.optLong("size", 0);
                info.sha256 = parseSha256(asset.optString("digest", ""));
                best = info;
            }
            return new UpdateCheckOutcome(true, best);
        } catch (Exception e) {
            return new UpdateCheckOutcome(false, null);
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) { }
        }
    }

    private UpdateCheckOutcome fetchUpdateFromWeb(String currentVersion) {
        if (parseVersion(currentVersion) == null) return new UpdateCheckOutcome(false, null);
        HttpURLConnection conn = null;
        try {
            URL feedUrl = new URL(UPDATE_RELEASES_URL + ".atom");
            conn = (HttpURLConnection) feedUrl.openConnection();
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", "LanMusicRemote-Android/" + currentVersion);
            conn.setRequestProperty("Accept", "application/atom+xml,application/xml,text/xml");
            int code = conn.getResponseCode();
            if (code != 200) return new UpdateCheckOutcome(false, null);
            String body = readTextLimited(conn.getInputStream(), 512 * 1024);
            List<String[]> candidates = new ArrayList<>();
            Matcher entries = Pattern.compile("<entry>(.*?)</entry>", Pattern.DOTALL).matcher(body);
            while (entries.find()) {
                String entry = entries.group(1);
                Matcher tagMatcher = Pattern.compile("/releases/tag/([A-Za-z0-9._-]+)").matcher(entry);
                if (!tagMatcher.find()) continue;
                String tag = tagMatcher.group(1);
                String version = stripVersionPrefix(tag);
                if (parseVersion(version) == null) continue;
                if (compareVersions(version, currentVersion) <= 0) continue;
                candidates.add(new String[]{tag, version});
            }
            Collections.sort(candidates, new Comparator<String[]>() {
                @Override
                public int compare(String[] a, String[] b) {
                    return -compareVersions(a[1], b[1]);
                }
            });
            for (int i = 0; i < candidates.size(); i++) {
                String tag = candidates.get(i)[0];
                String version = candidates.get(i)[1];
                String apkUrl = UPDATE_RELEASES_URL + "/download/" + tag
                        + "/lan-music-remote-" + version + "-android.apk";
                Boolean hasApk = releaseApkExists(apkUrl, currentVersion);
                if (hasApk == null) return new UpdateCheckOutcome(false, null);
                if (!hasApk) continue;
                UpdateInfo info = new UpdateInfo();
                info.latestVersion = version;
                info.apkUrl = apkUrl;
                return new UpdateCheckOutcome(true, info);
            }
            return new UpdateCheckOutcome(true, null);
        } catch (Exception e) {
            return new UpdateCheckOutcome(false, null);
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) { }
        }
    }

    private Boolean releaseApkExists(String apkUrl, String currentVersion) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(apkUrl).openConnection();
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("HEAD");
            conn.setRequestProperty("User-Agent", "LanMusicRemote-Android/" + currentVersion);
            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) return Boolean.TRUE;
            if (code == 404 || code == 410) return Boolean.FALSE;
            return null;
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) { }
        }
    }

    private void renderUpdateBanner() {
        if (updateSlot == null) return;
        updateSlot.removeAllViews();
        if (updateInfo == null || updateDismissed) {
            updateSlot.setVisibility(View.GONE);
            return;
        }
        updateSlot.setVisibility(View.VISIBLE);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(14), dp(4), dp(4), dp(4));
        bar.setBackground(shapeStroke(COLOR_CARD, 0xFF27583B, 14, 1));

        TextView text = new TextView(this);
        text.setTextColor(COLOR_FG);
        text.setTextSize(13.5f);
        text.setMaxLines(2);
        text.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(text, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

        if (updateState == UPDATE_DOWNLOADING) {
            text.setText(updateProgress > 0 ? "正在下载更新 " + updateProgress + "%" : "正在下载更新…");
        } else if (updateState == UPDATE_ERROR) {
            text.setText(TextUtils.isEmpty(updateError) ? "更新失败，请重试" : updateError);
            Button retry = makeSmallButton("重试", true);
            retry.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    beginUpdateFlow();
                }
            });
            LinearLayout.LayoutParams actionLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, dp(36));
            actionLp.leftMargin = dp(6);
            bar.addView(retry, actionLp);
        } else {
            text.setText("发现新版本 " + updateInfo.latestVersion);
            Button update = makeSmallButton("更新", true);
            update.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    beginUpdateFlow();
                }
            });
            LinearLayout.LayoutParams actionLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, dp(36));
            actionLp.leftMargin = dp(6);
            bar.addView(update, actionLp);
        }

        if (updateState != UPDATE_DOWNLOADING) {
            TextView close = new TextView(this);
            close.setText("×");
            close.setTextColor(COLOR_HINT);
            close.setTextSize(21);
            close.setGravity(Gravity.CENTER);
            close.setContentDescription("以后再说");
            close.setClickable(true);
            close.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    updateDismissed = true;
                    renderUpdateBanner();
                }
            });
            styleTextAction(close, COLOR_HINT);
            bar.addView(close, new LinearLayout.LayoutParams(dp(44), dp(44)));
        }

        FrameLayout.LayoutParams barLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        barLp.setMargins(dp(12), dp(10), dp(12), dp(4));
        updateSlot.addView(bar, barLp);
    }

    private void beginUpdateFlow() {
        if (updateInfo == null || updateDownloading) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            waitingInstallPermission = true;
            try {
                Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                startActivity(intent);
            } catch (Exception e) {
                waitingInstallPermission = false;
                updateState = UPDATE_ERROR;
                updateError = "请到系统设置允许安装未知应用";
                renderUpdateBanner();
            }
            return;
        }
        startUpdateDownload();
    }

    private void resumeUpdateAfterPermission() {
        if (destroyed || !waitingInstallPermission) return;
        waitingInstallPermission = false;
        if (updateInfo == null || updateDownloading) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            updateState = UPDATE_IDLE;
            renderUpdateBanner();
            return;
        }
        startUpdateDownload();
    }

    private void startUpdateDownload() {
        final UpdateInfo info = updateInfo;
        if (info == null || updateDownloading) return;
        updateDownloading = true;
        updateState = UPDATE_DOWNLOADING;
        updateProgress = 0;
        updateError = "";
        renderUpdateBanner();
        netExec.submit(new Runnable() {
            @Override
            public void run() {
                final String failure = downloadUpdateApk(info);
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed) return;
                        updateDownloading = false;
                        if (failure == null) {
                            updateState = UPDATE_IDLE;
                            updateError = "";
                            renderUpdateBanner();
                            launchUpdateInstaller();
                        } else {
                            updateState = UPDATE_ERROR;
                            updateError = failure;
                            renderUpdateBanner();
                            Toast.makeText(MainActivity.this, failure, Toast.LENGTH_SHORT).show();
                        }
                    }
                });
            }
        });
    }

    private void postUpdateProgress(final int pct) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (destroyed || !updateDownloading) return;
                updateProgress = pct;
                if (updateState == UPDATE_DOWNLOADING) renderUpdateBanner();
            }
        });
    }

    private String downloadUpdateApk(UpdateInfo info) {
        if (info == null || info.apkUrl == null || !info.apkUrl.startsWith("https://")) return "更新地址不正确";
        HttpURLConnection conn = null;
        InputStream in = null;
        FileOutputStream out = null;
        File tmp = new File(getFilesDir(), UPDATE_APK_FILE + ".part");
        File dst = new File(getFilesDir(), UPDATE_APK_FILE);
        try {
            conn = (HttpURLConnection) new URL(info.apkUrl).openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(15000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", "LanMusicRemote-Android");
            conn.setRequestProperty("Accept", "application/vnd.android.package-archive");
            int code = conn.getResponseCode();
            if (code != 200) return "下载失败（HTTP " + code + "）";
            if (tmp.exists()) tmp.delete();
            in = conn.getInputStream();
            out = new FileOutputStream(tmp);
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[16384];
            long total = 0;
            int lastPct = -1;
            long lastAt = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > 50L * 1024 * 1024) return "更新文件过大";
                out.write(buf, 0, n);
                digest.update(buf, 0, n);
                if (info.size > 0) {
                    int pct = (int) Math.min(99, total * 100 / info.size);
                    long now = SystemClock.uptimeMillis();
                    if (pct != lastPct && (pct >= 99 || now - lastAt >= 100)) {
                        lastPct = pct;
                        lastAt = now;
                        postUpdateProgress(pct);
                    }
                }
            }
            out.flush();
            out.close();
            out = null;
            in.close();
            in = null;
            if (info.size > 0 && total != info.size) return "更新文件不完整，请重试";
            if (info.sha256 != null && info.sha256.length() > 0) {
                String actual = sha256Hex(digest.digest());
                if (!info.sha256.equalsIgnoreCase(actual)) return "更新文件校验失败，请重试";
            }
            if (dst.exists()) dst.delete();
            if (!tmp.renameTo(dst)) return "无法保存更新文件";
            return null;
        } catch (SocketTimeoutException e) {
            return "下载超时，请重试";
        } catch (Exception e) {
            return "下载失败，请检查网络";
        } finally {
            if (out != null) try { out.close(); } catch (Exception ignored) { }
            if (in != null) try { in.close(); } catch (Exception ignored) { }
            if (conn != null) try { conn.disconnect(); } catch (Exception ignored) { }
            if (tmp.exists()) tmp.delete();
        }
    }

    private void launchUpdateInstaller() {
        File apk = new File(getFilesDir(), UPDATE_APK_FILE);
        if (!apk.isFile() || apk.length() <= 0) {
            updateState = UPDATE_ERROR;
            updateError = "更新文件不存在";
            renderUpdateBanner();
            return;
        }
        try {
            Uri uri = UpdateFileProvider.uriFor(this, apk);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (ActivityNotFoundException e) {
            updateState = UPDATE_ERROR;
            updateError = "无法打开系统安装器";
            renderUpdateBanner();
        } catch (Exception e) {
            updateState = UPDATE_ERROR;
            updateError = "无法打开系统安装器";
            renderUpdateBanner();
        }
    }

    private static String readTextLimited(InputStream is, int limit) throws IOException {
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = is.read(buf)) != -1) {
                if (total + n > limit) throw new IOException("response too large");
                bos.write(buf, 0, n);
                total += n;
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            try { is.close(); } catch (Exception ignored) { }
        }
    }

    private static String stripVersionPrefix(String value) {
        if (value == null) return "";
        String s = value.trim();
        if (s.startsWith("v") || s.startsWith("V")) s = s.substring(1);
        return s;
    }

    private static int[] parseVersion(String value) {
        String s = stripVersionPrefix(value);
        if (!s.matches("\\d+(\\.\\d+){1,3}")) return null;
        String[] parts = s.split("\\.");
        int[] out = new int[parts.length];
        try {
            for (int i = 0; i < parts.length; i++) out[i] = Integer.parseInt(parts[i]);
        } catch (Exception e) {
            return null;
        }
        return out;
    }

    private static int compareVersions(String a, String b) {
        int[] va = parseVersion(a);
        int[] vb = parseVersion(b);
        if (va == null || vb == null) return 0;
        int len = Math.max(va.length, vb.length);
        for (int i = 0; i < len; i++) {
            int x = i < va.length ? va[i] : 0;
            int y = i < vb.length ? vb[i] : 0;
            if (x != y) return x > y ? 1 : -1;
        }
        return 0;
    }

    private static String parseSha256(String digest) {
        if (digest == null) return "";
        String d = digest.trim();
        if (d.regionMatches(true, 0, "sha256:", 0, 7)) d = d.substring(7);
        return d.matches("[0-9a-fA-F]{64}") ? d.toLowerCase(Locale.US) : "";
    }

    private static String sha256Hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xff;
            if (v < 16) sb.append('0');
            sb.append(Integer.toHexString(v));
        }
        return sb.toString();
    }

    // ---------------- helpers ----------------

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (screen == Screen.WEB && !destroyed && handleMediaKey(event)) return true;
        return super.dispatchKeyEvent(event);
    }

    private boolean handleMediaKey(KeyEvent event) {
        if (event == null) return false;
        String action;
        switch (event.getKeyCode()) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_HEADSETHOOK:
                action = "toggle";
                break;
            case KeyEvent.KEYCODE_MEDIA_PLAY:
                action = "play";
                break;
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_STOP:
                action = "pause";
                break;
            case KeyEvent.KEYCODE_MEDIA_NEXT:
                action = "next";
                break;
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
                action = "prev";
                break;
            default:
                return false;
        }
        if (event.getAction() == KeyEvent.ACTION_UP && event.getRepeatCount() == 0 && web != null) {
            try {
                web.evaluateJavascript("(function(){try{if(window.__lanMusicMediaKey)window.__lanMusicMediaKey('"
                        + action + "');}catch(e){}})()", null);
            } catch (Exception ignored) { }
        }
        return true;
    }

    @Override
    public void onBackPressed() {
        if (screen == Screen.WEB) {
            final WebView w = web;
            final String base = activeBase;
            if (w != null && !destroyed) {
                try {
                    // 先让页面关掉弹层、音量浮窗或歌单详情；页面不处理时再回到连接首页。
                    w.evaluateJavascript(TV_BACK_JS, new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            if (destroyed || screen != Screen.WEB || web != w) return;
                            if ("true".equals(value) || "\"true\"".equals(value)) return;
                            leaveWebToHome(base);
                        }
                    });
                    return;
                } catch (Exception ignored) { }
            }
            leaveWebToHome(base);
            return;
        }
        if (screen == Screen.LOADING) {
            cancelLoading();
            return;
        }
        super.onBackPressed();
    }

    private void leaveWebToHome(String base) {
        if (destroyed) return;
        screen = Screen.HOME;
        connectSeq++;
        showHomeView(base == null ? "" : hostPort(base), "", "", false);
    }

    private static String normalizeBase(String raw) {
        if (raw == null) return null;
        String s = raw.trim().replaceAll("\\s+", "");
        if (s.isEmpty()) return null;
        if (s.regionMatches(true, 0, "http://", 0, 7)) {
            s = s.substring(7);
        } else if (s.regionMatches(true, 0, "https://", 0, 8)) {
            s = s.substring(8);
        } else if (s.contains("://")) {
            return null;
        }
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        if (s.contains("/") || s.contains("?") || s.contains("#")) return null;

        String host;
        String portStr = "";
        if (s.startsWith("[")) {
            int close = s.indexOf(']');
            if (close < 0) return null;
            host = s.substring(0, close + 1);
            if (s.length() > close + 1) {
                if (s.charAt(close + 1) != ':') return null;
                portStr = s.substring(close + 2);
            }
        } else {
            int colon = s.lastIndexOf(':');
            if (colon >= 0) {
                if (s.indexOf(':') != colon) return null;
                host = s.substring(0, colon);
                portStr = s.substring(colon + 1);
            } else {
                host = s;
            }
        }
        if (host.isEmpty()) return null;
        boolean ipv6 = host.startsWith("[") && host.endsWith("]") && host.matches("\\[[0-9A-Fa-f:]+\\]");
        if (!ipv6 && !host.matches("[A-Za-z0-9][A-Za-z0-9.-]*")) return null;
        int port = 8787;
        if (!portStr.isEmpty()) {
            if (!portStr.matches("\\d{1,5}")) return null;
            try { port = Integer.parseInt(portStr); } catch (Exception e) { return null; }
            if (port < 1 || port > 65535) return null;
        }
        return "http://" + host + ":" + port;
    }

    private static String hostPort(String base) {
        if (base == null) return "";
        String s = base;
        if (s.startsWith("http://")) s = s.substring(7);
        if (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private static boolean isSameOrigin(String base, Uri uri) {
        if (base == null || uri == null) return false;
        Uri b = Uri.parse(base);
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme)) return false;
        if (!"http".equalsIgnoreCase(b.getScheme())) return false;
        String hostA = b.getHost();
        String hostB = uri.getHost();
        return hostA != null && hostA.equalsIgnoreCase(hostB) && b.getPort() == uri.getPort();
    }

    private String formatTime(long ms) {
        if (ms <= 0) return "未知";
        Calendar now = Calendar.getInstance();
        Calendar t = Calendar.getInstance();
        t.setTime(new Date(ms));
        boolean sameDay = now.get(Calendar.YEAR) == t.get(Calendar.YEAR)
                && now.get(Calendar.DAY_OF_YEAR) == t.get(Calendar.DAY_OF_YEAR);
        SimpleDateFormat hm = new SimpleDateFormat("HH:mm", Locale.CHINA);
        if (sameDay) return "今天 " + hm.format(new Date(ms));
        Calendar y = (Calendar) now.clone();
        y.add(Calendar.DAY_OF_YEAR, -1);
        boolean yesterday = y.get(Calendar.YEAR) == t.get(Calendar.YEAR)
                && y.get(Calendar.DAY_OF_YEAR) == t.get(Calendar.DAY_OF_YEAR);
        if (yesterday) return "昨天 " + hm.format(new Date(ms));
        SimpleDateFormat md = new SimpleDateFormat("M月d日 HH:mm", Locale.CHINA);
        return md.format(new Date(ms));
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private LinearLayout.LayoutParams matchWrap() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private GradientDrawable shape(int color, int radiusDp) {
        GradientDrawable g = new GradientDrawable();
        g.setShape(GradientDrawable.RECTANGLE);
        g.setColor(color);
        g.setCornerRadius(dp(radiusDp));
        return g;
    }

    private GradientDrawable shapeStroke(int fill, int stroke, int radiusDp, int strokeDp) {
        GradientDrawable g = shape(fill, radiusDp);
        g.setStroke(dp(strokeDp), stroke);
        return g;
    }

    private void showSoftKeyboard(final EditText input) {
        if (input == null) return;
        input.requestFocus();
        input.post(new Runnable() {
            @Override
            public void run() {
                try {
                    InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (imm != null) imm.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
                } catch (Exception ignored) { }
            }
        });
    }

    private void hideSoftKeyboard() {
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            View decor = getWindow().getDecorView();
            if (imm != null && decor != null && decor.getWindowToken() != null) {
                imm.hideSoftInputFromWindow(decor.getWindowToken(), 0);
            }
        } catch (Exception ignored) { }
    }

    private void styleTextAction(final TextView view, final int normalColor) {
        view.setFocusable(true);
        view.setFocusableInTouchMode(tvMode);
        view.setClickable(true);
        view.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override
            public void onFocusChange(View v, boolean hasFocus) {
                view.setTextColor(hasFocus ? COLOR_FG : normalColor);
                if (hasFocus) view.setBackground(shapeStroke(0xFF25292E, COLOR_ACCENT, 10, 2));
                else view.setBackground(null);
            }
        });
    }

    private Drawable buttonBackground(boolean primary, boolean small) {
        int radius = small ? 11 : 13;
        int normalFill = primary ? COLOR_ACCENT : (small ? 0xFF25292E : 0xFF24282D);
        int normalStroke = primary ? COLOR_ACCENT : COLOR_LINE;
        int focusFill = primary ? COLOR_ACCENT : 0xFF323842;
        int focusStroke = primary ? COLOR_FG : COLOR_ACCENT;
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused},
                shapeStroke(focusFill, focusStroke, radius, small ? 2 : 3));
        states.addState(new int[]{android.R.attr.state_pressed},
                shapeStroke(focusFill, focusStroke, radius, small ? 2 : 3));
        states.addState(StateSet.WILD_CARD, shapeStroke(normalFill, normalStroke, radius, 1));
        int rippleColor = primary ? 0x40000000 : 0x33FFFFFF;
        return new RippleDrawable(ColorStateList.valueOf(rippleColor), states, null);
    }

    private Button makeButton(String text, boolean primary) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(text);
        b.setTextSize(16);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setStateListAnimator(null);
        b.setElevation(0);
        b.setFocusable(true);
        if (tvMode) b.setFocusableInTouchMode(true);
        if (primary) {
            b.setTextColor(COLOR_ACCENT_INK);
            b.setBackground(buttonBackground(true, false));
        } else {
            b.setTextColor(COLOR_FG);
            b.setBackground(buttonBackground(false, false));
        }
        return b;
    }

    private Button makeSmallButton(String text, boolean primary) {
        Button b = new Button(this);
        b.setAllCaps(false);
        b.setText(text);
        b.setTextSize(13);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setStateListAnimator(null);
        b.setElevation(0);
        b.setPadding(dp(14), 0, dp(14), 0);
        b.setFocusable(true);
        if (tvMode) b.setFocusableInTouchMode(true);
        if (primary) {
            b.setTextColor(COLOR_ACCENT_INK);
            b.setBackground(buttonBackground(true, true));
        } else {
            b.setTextColor(0xFFD8DDE2);
            b.setBackground(buttonBackground(false, true));
        }
        return b;
    }
}
