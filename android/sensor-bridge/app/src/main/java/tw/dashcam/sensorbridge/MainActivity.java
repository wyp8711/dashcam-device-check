package tw.dashcam.sensorbridge;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.location.Location;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

public final class MainActivity extends Activity {
    private SharedPreferences prefs;
    private TextView status, addrs, log;
    private CheckBox cbBt, cbLan, cbPlain;
    private EditText port, token;
    private Button toggle;
    private final Handler ui = new Handler();
    private final Runnable tick = new Runnable() { @Override public void run() { refresh(); ui.postDelayed(this, 1000); } };

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        prefs = getSharedPreferences(BridgeService.PREFS, MODE_PRIVATE);
        if (prefs.getString("token", "").isEmpty()) prefs.edit().putString("token", newToken()).apply();
        buildUi();
        askPermissions();
    }

    @Override protected void onResume() { super.onResume(); ui.post(tick); }
    @Override protected void onPause() { super.onPause(); ui.removeCallbacks(tick); }

    private static String newToken() { return String.format(Locale.ROOT, "%06d", new SecureRandom().nextInt(1_000_000)); }

    private int dp(int v) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()); }

    private TextView text(LinearLayout parent, String s, int sp, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(6), 0, dp(2));
        t.setTextIsSelectable(true);
        parent.addView(t);
        return t;
    }

    private Button button(LinearLayout parent, String s, View.OnClickListener l) {
        Button btn = new Button(this);
        btn.setText(s);
        btn.setAllCaps(false);
        btn.setOnClickListener(l);
        parent.addView(btn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return btn;
    }

    private EditText field(LinearLayout parent, String label, String value) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        TextView l = new TextView(this);
        l.setText(label);
        l.setTextSize(15);
        row.addView(l);
        EditText e = new EditText(this);
        e.setText(value);
        e.setInputType(InputType.TYPE_CLASS_NUMBER);
        e.setSingleLine(true);
        row.addView(e, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        parent.addView(row);
        return e;
    }

    private void buildUi() {
        ScrollView sv = new ScrollView(this);
        sv.setFitsSystemWindows(true);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(12), dp(16), dp(24));
        sv.addView(root);

        text(root, "行車感測器傳送", 22, true);
        text(root, "把手機的 GPS 與加速度送給筆電上的行車記錄器。手機請牢固固定在車上（加速度才準），螢幕可以關掉。", 14, false);

        toggle = button(root, "開始傳送", v -> {
            if (BridgeService.instance != null) BridgeService.stop(this);
            else { saveSettings(); if (hasLocation()) BridgeService.start(this); else askPermissions(); }
            ui.postDelayed(this::refresh, 300);
        });

        status = text(root, "", 15, false);
        status.setTypeface(Typeface.MONOSPACE);

        text(root, "連線方式", 18, true);
        cbBt = new CheckBox(this);
        cbBt.setText("藍牙（SPP 序列埠）");
        cbBt.setChecked(prefs.getBoolean("bt", true));
        root.addView(cbBt);
        text(root, "第一次：按下方「打開藍牙設定」讓手機可被搜尋，在筆電「設定 → 藍牙與裝置 → 新增裝置」配對這支手機。之後在行車記錄器按「連接 USB GPS／藍牙手機」選這支手機。", 13, false);
        button(root, "打開藍牙設定（配對用）", v -> startActivity(new Intent(Settings.ACTION_BLUETOOTH_SETTINGS)));

        cbLan = new CheckBox(this);
        cbLan.setText("區域網路（加密 WebSocket，wss）");
        cbLan.setChecked(prefs.getBoolean("lan", true));
        root.addView(cbLan);
        text(root, "筆電和手機要在同一個網路：筆電連手機的熱點、手機連筆電的行動熱點，或用 USB 網路共用都可以（不需要網際網路）。", 13, false);
        port = field(root, "埠號 ", String.valueOf(prefs.getInt("port", BridgeService.DEFAULT_PORT)));
        token = field(root, "配對碼 ", prefs.getString("token", ""));
        button(root, "換一個配對碼", v -> token.setText(newToken()));
        cbPlain = new CheckBox(this);
        cbPlain.setText("同時開未加密 ws（埠號＋1）：新版 Chrome 允許網頁經你同意後連區域網路的 ws，就不用信任憑證");
        cbPlain.setChecked(prefs.getBoolean("plainWs", true));
        root.addView(cbPlain);

        addrs = text(root, "", 15, false);
        addrs.setTypeface(Typeface.MONOSPACE);

        text(root, "其他", 18, true);
        button(root, "電池最佳化設定（建議把本 App 設成「不限制」）", v -> {
            try { startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (Exception ignored) {}
        });
        text(root, "設定改了要按「停止」再「開始傳送」才會生效。", 13, false);

        text(root, "紀錄", 18, true);
        log = text(root, "", 12, false);
        log.setTypeface(Typeface.MONOSPACE);

        setContentView(sv);
    }

    private void saveSettings() {
        int p;
        try { p = Integer.parseInt(port.getText().toString().trim()); } catch (NumberFormatException e) { p = BridgeService.DEFAULT_PORT; }
        if (p < 1024 || p > 65534) p = BridgeService.DEFAULT_PORT;
        String t = token.getText().toString().trim();
        prefs.edit().putBoolean("bt", cbBt.isChecked()).putBoolean("lan", cbLan.isChecked()).putBoolean("plainWs", cbPlain.isChecked())
                .putInt("port", p).putString("token", t).apply();
    }

    private boolean hasLocation() { return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED; }

    private void askPermissions() {
        List<String> need = new ArrayList<>();
        if (!hasLocation()) { need.add(Manifest.permission.ACCESS_FINE_LOCATION); need.add(Manifest.permission.ACCESS_COARSE_LOCATION); }
        if (Build.VERSION.SDK_INT >= 31 && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.BLUETOOTH_CONNECT);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), 1);
    }

    @Override public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        refresh();
    }

    private static List<String[]> ipv4() {
        List<String[]> out = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                    if (!(a instanceof Inet4Address)) continue;
                    String n = ni.getName();
                    String kind = n.startsWith("rmnet") || n.startsWith("ccmni") ? "行動網路（筆電連不到）"
                            : n.startsWith("rndis") || n.startsWith("usb") ? "USB 網路共用"
                            : n.startsWith("ap") || n.startsWith("swlan") || n.equals("wlan1") ? "手機熱點"
                            : n.startsWith("wlan") ? "Wi-Fi" : n;
                    out.add(new String[]{a.getHostAddress(), kind});
                }
            }
        } catch (Exception ignored) {}
        return out;
    }

    private void refresh() {
        BridgeService s = BridgeService.instance;
        toggle.setText(s != null ? "停止" : "開始傳送");
        StringBuilder b = new StringBuilder();
        if (!hasLocation()) b.append("⚠ 尚未允許定位權限，請按「開始傳送」後允許\n");
        if (s == null) b.append("狀態：未傳送\n");
        else {
            Location f = s.lastFix;
            if (f == null) b.append("GPS：等待定位（衛星 ").append(s.satsUsed).append("/").append(s.satsSeen).append("）\n");
            else {
                long age = (SystemClock.elapsedRealtimeNanos() - f.getElapsedRealtimeNanos()) / 1_000_000_000L;
                b.append(String.format(Locale.ROOT, "GPS：%.5f, %.5f ±%.0fm\n     %s km/h，衛星 %d/%d，%d 秒前\n",
                        f.getLatitude(), f.getLongitude(), f.getAccuracy(), f.hasSpeed() ? String.valueOf(Math.round(f.getSpeed() * 3.6)) : "--",
                        s.satsUsed, s.satsSeen, age));
            }
            b.append(String.format(Locale.ROOT, "加速度：%.2f g（最大 %.2f g）\n", s.lastPeakG, s.maxG));
            b.append("藍牙：").append(s.btState).append('\n');
            b.append("區域網路：").append(s.wsState).append('\n');
            b.append("已連線：").append(s.hub.count() == 0 ? "無" : s.hub.names()).append('\n');
        }
        status.setText(b.toString().trim());

        StringBuilder a = new StringBuilder("在筆電輸入（行車記錄器 → 設定 → 手機區域網路）：\n");
        int p = prefs.getInt("port", BridgeService.DEFAULT_PORT);
        String t = prefs.getString("token", "");
        List<String[]> ips = ipv4();
        if (ips.isEmpty()) a.append("（目前沒有網路介面，請開熱點或連 Wi-Fi）");
        for (String[] ip : ips) a.append("\n").append(ip[1]).append("：\n  ").append(ip[0]).append(':').append(p).append("  配對碼 ").append(t)
                .append("\n  若筆電連不上，先在筆電瀏覽器開這個網址信任憑證：\n  https://").append(ip[0]).append(':').append(p).append("/?k=").append(t);
        a.append("\n\n憑證指紋：").append(SelfSignedCert.fingerprint(getFilesDir()));
        addrs.setText(a.toString());
        log.setText(s != null ? s.logText() : "");
    }
}
