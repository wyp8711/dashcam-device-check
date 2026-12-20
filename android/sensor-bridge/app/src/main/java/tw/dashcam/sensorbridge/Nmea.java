package tw.dashcam.sensorbridge;

import java.util.Calendar;
import java.util.Locale;
import java.util.TimeZone;

/**
 * 產生 NMEA 0183 句子。筆電端 App 原本就會解析 USB GPS 的 $GPRMC 與 $GPGGA，
 * 所以手機送一樣的句子，再加一個自訂的 $PDCAC 加速度句（P 開頭是 NMEA 保留給廠商自訂的前綴）。
 */
public final class Nmea {
    private Nmea() {}

    static final double MS_TO_KNOT = 1 / 0.514444;

    /** 加上 *XX 校驗碼與 CRLF */
    public static String wrap(String body) {
        int c = 0;
        for (int i = 0; i < body.length(); i++) c ^= body.charAt(i);
        return '$' + body + '*' + String.format(Locale.ROOT, "%02X", c) + "\r\n";
    }

    private static String lat(double v) {
        double a = Math.abs(v);
        int d = (int) a;
        return String.format(Locale.ROOT, "%02d%07.4f,%s", d, (a - d) * 60, v < 0 ? "S" : "N");
    }

    private static String lon(double v) {
        double a = Math.abs(v);
        int d = (int) a;
        return String.format(Locale.ROOT, "%03d%07.4f,%s", d, (a - d) * 60, v < 0 ? "W" : "E");
    }

    private static Calendar utc(long timeMs) {
        Calendar c = Calendar.getInstance(TimeZone.getTimeZone("UTC"), Locale.ROOT);
        c.setTimeInMillis(timeMs);
        return c;
    }

    private static String hms(Calendar c) {
        return String.format(Locale.ROOT, "%02d%02d%02d.%02d", c.get(Calendar.HOUR_OF_DAY), c.get(Calendar.MINUTE),
                c.get(Calendar.SECOND), c.get(Calendar.MILLISECOND) / 10);
    }

    /** speedMs、bearingDeg 可為 NaN（未知） */
    public static String rmc(long timeMs, double latDeg, double lonDeg, double speedMs, double bearingDeg) {
        Calendar c = utc(timeMs);
        String date = String.format(Locale.ROOT, "%02d%02d%02d", c.get(Calendar.DAY_OF_MONTH), c.get(Calendar.MONTH) + 1,
                c.get(Calendar.YEAR) % 100);
        String spd = Double.isNaN(speedMs) ? "" : String.format(Locale.ROOT, "%.2f", speedMs * MS_TO_KNOT);
        String brg = Double.isNaN(bearingDeg) ? "" : String.format(Locale.ROOT, "%.1f", bearingDeg);
        return wrap("GPRMC," + hms(c) + ",A," + lat(latDeg) + "," + lon(lonDeg) + "," + spd + "," + brg + "," + date + ",,,A");
    }

    /** 沒定位時的 RMC（狀態 V），讓筆電知道「有連上，但還沒定位」 */
    public static String rmcVoid(long timeMs) {
        Calendar c = utc(timeMs);
        String date = String.format(Locale.ROOT, "%02d%02d%02d", c.get(Calendar.DAY_OF_MONTH), c.get(Calendar.MONTH) + 1,
                c.get(Calendar.YEAR) % 100);
        return wrap("GPRMC," + hms(c) + ",V,,,,,,," + date + ",,,N");
    }

    /**
     * hdop 欄位放「Android 回報的水平精度（公尺）÷ 5」，筆電端用 HDOP × 5 推回精度，
     * 這樣不必改既有的 USB GPS 解析邏輯。altitude 可為 NaN。
     */
    public static String gga(long timeMs, double latDeg, double lonDeg, int sats, double accuracyM, double altitude) {
        String hdop = String.format(Locale.ROOT, "%.1f", Math.max(0.1, accuracyM / 5));
        String alt = Double.isNaN(altitude) ? ",," : String.format(Locale.ROOT, "%.1f,M", altitude);
        return wrap("GPGGA," + hms(utc(timeMs)) + "," + lat(latDeg) + "," + lon(lonDeg) + ",1," + String.format(Locale.ROOT, "%02d", sats)
                + "," + hdop + "," + alt + ",,,,");
    }

    /**
     * 自訂加速度句：$PDCAC,時間(ms, 手機開機後),ax,ay,az,峰值g,樣本數*XX
     * ax/ay/az：這段時間的平均線性加速度（m/s²，已扣重力，手機座標軸）
     * 峰值g：這段時間內線性加速度大小的最大值 ÷ 9.80665（撞擊偵測用這個，才不會漏掉短暫尖峰）
     */
    public static String accel(long uptimeMs, float ax, float ay, float az, float peakG, int samples) {
        return wrap(String.format(Locale.ROOT, "PDCAC,%d,%.3f,%.3f,%.3f,%.3f,%d", uptimeMs, ax, ay, az, peakG, samples));
    }
}
