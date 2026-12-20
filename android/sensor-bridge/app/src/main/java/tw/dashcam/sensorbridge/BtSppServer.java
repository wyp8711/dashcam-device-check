package tw.dashcam.sensorbridge;

import android.annotation.SuppressLint;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothServerSocket;
import android.bluetooth.BluetoothSocket;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * 藍牙 SPP（序列埠）伺服器。筆電與手機配對後，Windows 會為手機的 SPP 服務建立一個 COM 埠，
 * Chrome／Edge 的 Web Serial（117 版以上也可直接選藍牙 RFCOMM 服務）就能像讀 USB GPS 一樣讀 NMEA。
 * 用標準 SPP UUID，因為 Chrome 只開放這個 Bluetooth SIG 範圍內的 UUID。
 */
@SuppressLint("MissingPermission") // 權限在 MainActivity 申請，沒有權限時 start() 會丟 SecurityException
public final class BtSppServer {
    public static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    private final BluetoothAdapter adapter;
    private final Hub hub;
    private final WsServer.Log log;
    private BluetoothServerSocket server;
    private volatile boolean running;

    public BtSppServer(BluetoothAdapter adapter, Hub hub, WsServer.Log log) { this.adapter = adapter; this.hub = hub; this.log = log; }

    public void start() throws IOException {
        running = true;
        Thread t = new Thread(this::loop, "bt-accept");
        t.setDaemon(true);
        t.start();
    }

    private void loop() {
        while (running) {
            try {
                if (!adapter.isEnabled()) { Thread.sleep(2000); continue; }
                if (server == null) server = adapter.listenUsingRfcommWithServiceRecord("Dashcam Sensor Bridge", SPP);
                BluetoothSocket s = server.accept();
                String who;
                try { who = "藍牙 " + s.getRemoteDevice().getName(); } catch (SecurityException e) { who = "藍牙裝置"; }
                BtClient c = new BtClient(who, s);
                hub.add(c);
                log.log("藍牙已連線：" + who);
                // 讀到 -1 代表對方斷線
                Thread r = new Thread(() -> {
                    try { InputStream in = s.getInputStream(); byte[] b = new byte[256]; while (in.read(b) >= 0) { /* 不需要內容 */ } }
                    catch (IOException ignored) {}
                    c.close();
                    log.log("藍牙已中斷：" + c.name);
                }, "bt-read");
                r.setDaemon(true);
                r.start();
            } catch (InterruptedException e) {
                return;
            } catch (IOException | SecurityException e) {
                if (!running) return;
                log.log("藍牙等待連線失敗：" + e.getMessage());
                closeServer();
                try { Thread.sleep(3000); } catch (InterruptedException ie) { return; }
            }
        }
    }

    private void closeServer() {
        try { if (server != null) server.close(); } catch (IOException ignored) {}
        server = null;
    }

    public void stop() {
        running = false;
        closeServer();
    }

    static final class BtClient extends LineClient {
        private final BluetoothSocket socket;
        private final OutputStream out;
        BtClient(String name, BluetoothSocket socket) throws IOException { super(name); this.socket = socket; this.out = socket.getOutputStream(); }
        @Override protected void writeLine(String line) throws IOException {
            out.write(line.getBytes(StandardCharsets.US_ASCII));
            out.flush();
        }
        @Override protected void closeTransport() { try { socket.close(); } catch (IOException ignored) {} }
    }
}
