package tw.dashcam.sensorbridge;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.bluetooth.BluetoothManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.GnssStatus;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;

import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;

/**
 * 前景服務：讀 GPS 與加速度計，轉成 NMEA 文字行，同時從藍牙 SPP 與區域網路 WebSocket 送出。
 * 前景服務＋部分喚醒鎖讓螢幕關掉後也能繼續送。
 */
@SuppressLint("MissingPermission")
public final class BridgeService extends Service implements SensorEventListener, LocationListener {
    public static final String PREFS = "bridge";
    public static final int DEFAULT_PORT = 8766;
    private static final String CHANNEL = "bridge";

    /** 給畫面讀的狀態 */
    public static volatile BridgeService instance;
    public final Hub hub = new Hub();
    public volatile Location lastFix;
    public volatile int satsUsed, satsSeen;
    public volatile float lastPeakG, maxG;
    public volatile long lastAccelMs, linesSent;
    public volatile String btState = "關閉", wsState = "關閉";
    private final ArrayDeque<String> logs = new ArrayDeque<>();

    private LocationManager lm;
    private SensorManager sm;
    private HandlerThread sensorThread;
    private Handler sensorHandler, main;
    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifiLock;
    private BtSppServer bt;
    private WsServer wss, ws;
    private GnssStatus.Callback gnss;

    // 加速度累加（感測器執行緒）
    private boolean useLinear;
    private final float[] gravity = new float[3];
    private boolean gravityInit;
    private float sx, sy, sz, peak;
    private int n;
    private int accelHz = 10;

    public static void start(Context c) {
        Intent i = new Intent(c, BridgeService.class);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }

    public static void stop(Context c) { c.stopService(new Intent(c, BridgeService.class)); }

    public synchronized void log(String s) {
        logs.addFirst(new SimpleDateFormat("HH:mm:ss", Locale.ROOT).format(new Date()) + "  " + s);
        while (logs.size() > 30) logs.removeLast();
    }

    public synchronized String logText() { return String.join("\n", logs); }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        main = new Handler(getMainLooper());
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(CHANNEL, "傳送中", NotificationManager.IMPORTANCE_LOW));
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Notification notif = new Notification.Builder(this, CHANNEL)
                .setContentTitle("正在傳送 GPS 與加速度給筆電")
                .setContentText("點一下打開設定；停止請到 App 內按「停止」")
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setOngoing(true)
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        else startForeground(1, notif);
        instance = this;

        PowerManager pm = getSystemService(PowerManager.class);
        wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sensorbridge:run");
        wake.acquire();

        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        accelHz = p.getInt("accelHz", 10);
        startLocation(p.getInt("gpsMs", 1000));
        startAccel();
        if (p.getBoolean("bt", true)) startBt();
        if (p.getBoolean("lan", true)) startLan(p.getInt("port", DEFAULT_PORT), p.getString("token", ""), p.getBoolean("plainWs", true));
        log("服務已啟動");
    }

    private void startLocation(int intervalMs) {
        lm = getSystemService(LocationManager.class);
        if (!lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) log("手機的定位（GPS）是關閉的，請到設定開啟");
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, intervalMs, 0, this, getMainLooper());
            gnss = new GnssStatus.Callback() {
                @Override public void onSatelliteStatusChanged(GnssStatus s) {
                    int used = 0;
                    for (int i = 0; i < s.getSatelliteCount(); i++) if (s.usedInFix(i)) used++;
                    satsUsed = used; satsSeen = s.getSatelliteCount();
                }
            };
            lm.registerGnssStatusCallback(gnss, main);
        } catch (SecurityException e) {
            log("沒有定位權限：" + e.getMessage());
        }
        // 沒定位時每秒送一次「尚未定位」，筆電才知道連線還在
        main.postDelayed(new Runnable() {
            @Override public void run() {
                if (instance != BridgeService.this) return;
                Location f = lastFix;
                if (f == null || SystemClock.elapsedRealtime() - f.getElapsedRealtimeNanos() / 1_000_000 > 3000) {
                    send(Nmea.rmcVoid(System.currentTimeMillis()));
                }
                main.postDelayed(this, 1000);
            }
        }, 1000);
    }

    @Override public void onLocationChanged(Location l) {
        lastFix = l;
        long t = l.getTime();
        double spd = l.hasSpeed() ? l.getSpeed() : Double.NaN;
        double brg = l.hasBearing() ? l.getBearing() : Double.NaN;
        double alt = l.hasAltitude() ? l.getAltitude() : Double.NaN;
        float acc = l.hasAccuracy() ? l.getAccuracy() : 10f;
        String gga = Nmea.gga(t, l.getLatitude(), l.getLongitude(), satsUsed, acc, alt);
        String rmc = Nmea.rmc(t, l.getLatitude(), l.getLongitude(), spd, brg);
        send(gga);
        send(rmc); // 筆電端以 RMC 為一筆定位，所以 GGA（精度）先送
        hub.setGreeting(gga + rmc);
    }

    @Override public void onProviderDisabled(String provider) { log("GPS 被關閉"); }
    @Override public void onProviderEnabled(String provider) { log("GPS 已開啟"); }
    @Override public void onStatusChanged(String provider, int status, Bundle extras) {}

    private void startAccel() {
        sm = getSystemService(SensorManager.class);
        Sensor s = sm.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
        useLinear = s != null;
        if (s == null) s = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        if (s == null) { log("這支手機沒有加速度計"); return; }
        sensorThread = new HandlerThread("sensors");
        sensorThread.start();
        sensorHandler = new Handler(sensorThread.getLooper());
        sm.registerListener(this, s, 10_000 /* 約 100 Hz */, sensorHandler);
        sensorHandler.postDelayed(new Runnable() {
            @Override public void run() {
                flushAccel();
                if (sensorHandler != null) sensorHandler.postDelayed(this, 1000 / Math.max(1, accelHz));
            }
        }, 1000 / Math.max(1, accelHz));
        log("加速度計：" + s.getName() + (useLinear ? "（線性加速度，已扣重力）" : "（原始值，App 自行扣重力）"));
    }

    @Override public void onSensorChanged(SensorEvent e) {
        float x = e.values[0], y = e.values[1], z = e.values[2];
        if (!useLinear) {
            // 低通濾波估重力再扣掉
            if (!gravityInit) { gravity[0] = x; gravity[1] = y; gravity[2] = z; gravityInit = true; }
            final float a = 0.9f;
            gravity[0] = a * gravity[0] + (1 - a) * x; gravity[1] = a * gravity[1] + (1 - a) * y; gravity[2] = a * gravity[2] + (1 - a) * z;
            x -= gravity[0]; y -= gravity[1]; z -= gravity[2];
        }
        sx += x; sy += y; sz += z; n++;
        float g = (float) (Math.sqrt(x * x + y * y + z * z) / SensorManager.GRAVITY_EARTH);
        if (g > peak) peak = g;
    }

    private void flushAccel() {
        if (n == 0) return;
        String line = Nmea.accel(SystemClock.uptimeMillis(), sx / n, sy / n, sz / n, peak, n);
        lastPeakG = peak; lastAccelMs = SystemClock.elapsedRealtime();
        if (peak > maxG) maxG = peak;
        sx = sy = sz = peak = 0; n = 0;
        send(line);
    }

    @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}

    private void send(String line) {
        hub.broadcast(line);
        if (hub.count() > 0) linesSent++;
    }

    private void startBt() {
        BluetoothManager bm = getSystemService(BluetoothManager.class);
        if (bm == null || bm.getAdapter() == null) { btState = "這支手機沒有藍牙"; return; }
        try {
            bt = new BtSppServer(bm.getAdapter(), hub, this::log);
            bt.start();
            btState = "等待筆電連線（SPP）";
        } catch (Exception e) { btState = "無法啟動：" + e.getMessage(); }
    }

    private void startLan(int port, String token, boolean plainWs) {
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            //noinspection deprecation
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "sensorbridge:wifi");
            wifiLock.acquire();
        } catch (Exception ignored) {}
        try {
            wss = new WsServer(hub, port, SelfSignedCert.load(getFilesDir()), token, this::log);
            wss.start();
            wsState = "wss 埠 " + port;
        } catch (Exception e) { wsState = "wss 無法啟動：" + e.getMessage(); log(wsState); }
        if (plainWs) {
            try {
                ws = new WsServer(hub, port + 1, null, token, this::log);
                ws.start();
                wsState += "、ws 埠 " + (port + 1);
            } catch (Exception e) { log("ws 無法啟動：" + e.getMessage()); }
        }
    }

    @Override public void onDestroy() {
        instance = null;
        try { lm.removeUpdates(this); } catch (Exception ignored) {}
        try { if (gnss != null) lm.unregisterGnssStatusCallback(gnss); } catch (Exception ignored) {}
        if (sm != null) sm.unregisterListener(this);
        if (sensorThread != null) { sensorThread.quitSafely(); sensorHandler = null; }
        if (bt != null) bt.stop();
        if (wss != null) wss.stop();
        if (ws != null) ws.stop();
        hub.closeAll();
        if (wake != null && wake.isHeld()) wake.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        main.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
