package com.lanmusic.remote;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity implements View.OnClickListener {
    private WebView web;
    private EditText et;
    private TextView errText;
    private SharedPreferences sp;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        sp = getSharedPreferences("cfg", MODE_PRIVATE);
        String base = sp.getString("base", "");
        if (base.length() == 0) showSetup(); else load(base);
    }

    private void showSetup() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.parseColor("#111214"));
        int pad = (int) (24 * getResources().getDisplayMetrics().density);
        root.setPadding(pad, pad, pad, pad);

        TextView t = new TextView(this);
        t.setText("连接电脑上的音乐遥控");
        t.setTextColor(Color.WHITE);
        t.setTextSize(20);
        root.addView(t, new LinearLayout.LayoutParams(-1, -2));

        TextView hint = new TextView(this);
        hint.setText("电脑启动 start.cmd 后会显示地址，例如 192.168.0.125:8787。手机和电脑要连同一个局域网。");
        hint.setTextColor(Color.parseColor("#9aa0a6"));
        hint.setTextSize(13);
        hint.setPadding(0, pad / 3, 0, pad / 2);
        root.addView(hint, new LinearLayout.LayoutParams(-1, -2));

        et = new EditText(this);
        et.setHint("192.168.0.125:8787");
        et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        et.setTextColor(Color.WHITE);
        et.setHintTextColor(Color.parseColor("#6b7075"));
        et.setBackgroundColor(Color.parseColor("#1b1d21"));
        et.setPadding(pad / 2, pad / 3, pad / 2, pad / 3);
        root.addView(et, new LinearLayout.LayoutParams(-1, -2));

        Button btn = new Button(this);
        btn.setText("连接");
        btn.setBackgroundColor(Color.parseColor("#1ed760"));
        btn.setTextColor(Color.parseColor("#06210f"));
        btn.setOnClickListener(this);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = pad / 2;
        root.addView(btn, lp);

        errText = new TextView(this);
        errText.setTextColor(Color.parseColor("#ff4d4f"));
        errText.setTextSize(13);
        errText.setPadding(0, pad / 3, 0, 0);
        root.addView(errText, new LinearLayout.LayoutParams(-1, -2));

        setContentView(root);
    }

    @Override
    public void onClick(View v) {
        String addr = et.getText().toString().trim();
        if (addr.length() == 0) { errText.setText("请填写电脑地址"); return; }
        if (!addr.startsWith("http")) addr = "http://" + addr;
        if (addr.endsWith("/")) addr = addr.substring(0, addr.length() - 1);
        if (addr.indexOf(":", 6) < 0) addr = addr + ":8787";
        sp.edit().putString("base", addr).apply();
        load(addr);
    }

    private void load(String base) {
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        web.setBackgroundColor(Color.parseColor("#111214"));
        web.setWebViewClient(new Client());
        web.loadUrl(base + "/");
        setContentView(web, new ViewGroup.LayoutParams(-1, -1));
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    static class Client extends WebViewClient { }
}
