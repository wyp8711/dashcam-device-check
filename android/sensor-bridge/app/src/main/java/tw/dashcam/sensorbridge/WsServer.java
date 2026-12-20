package tw.dashcam.sensorbridge;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;

/**
 * 極簡 WebSocket 伺服器（RFC 6455，只送文字訊框）。同時當小網頁伺服器：
 * 直接用瀏覽器打開 https://手機IP:埠/ 會看到「憑證已信任」的說明頁，這就是信任自簽憑證的步驟。
 * 連線要帶 ?k=配對碼，避免同一個網路裡的其他人讀到你的位置。
 */
public final class WsServer {
    public interface Log { void log(String msg); }

    private final Hub hub;
    private final int port;
    private final SSLContext tls; // null = ws://
    private final String token;
    private final Log log;
    private ServerSocket server;
    private volatile boolean running;

    public WsServer(Hub hub, int port, SSLContext tls, String token, Log log) {
        this.hub = hub; this.port = port; this.tls = tls; this.token = token; this.log = log;
    }

    public void start() throws IOException {
        if (tls != null) {
            SSLServerSocket s = (SSLServerSocket) tls.getServerSocketFactory().createServerSocket();
            server = s;
        } else server = new ServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(port));
        running = true;
        Thread t = new Thread(this::acceptLoop, "ws-accept-" + port);
        t.setDaemon(true);
        t.start();
    }

    public void stop() {
        running = false;
        try { if (server != null) server.close(); } catch (IOException ignored) {}
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket s = server.accept();
                Thread t = new Thread(() -> handle(s), "ws-conn");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                if (running) log.log("WebSocket 伺服器錯誤：" + e.getMessage());
                try { Thread.sleep(500); } catch (InterruptedException ie) { return; }
            }
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\n') break;
            if (c != '\r') b.write(c);
            if (b.size() > 8192) throw new IOException("header too long");
        }
        if (c < 0 && b.size() == 0) return null;
        return b.toString("UTF-8");
    }

    private void handle(Socket s) {
        try {
            s.setTcpNoDelay(true);
            s.setSoTimeout(15000);
            if (s instanceof SSLSocket) ((SSLSocket) s).startHandshake();
            InputStream in = s.getInputStream();
            OutputStream out = s.getOutputStream();
            String req = readLine(in);
            if (req == null) { s.close(); return; }
            Map<String, String> h = new HashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int i = line.indexOf(':');
                if (i > 0) h.put(line.substring(0, i).trim().toLowerCase(Locale.ROOT), line.substring(i + 1).trim());
            }
            String[] parts = req.split(" ");
            String path = parts.length > 1 ? parts[1] : "/";
            String k = query(path, "k");
            String key = h.get("sec-websocket-key");
            boolean upgrade = key != null && "websocket".equalsIgnoreCase(h.get("upgrade"));
            if (!upgrade) { page(out, k); s.close(); return; }
            if (token != null && !token.isEmpty() && !token.equals(k)) {
                out.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                out.flush(); s.close();
                log.log("拒絕連線（配對碼錯誤）：" + s.getInetAddress().getHostAddress());
                return;
            }
            String accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1")
                    .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)));
            out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "
                    + accept + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
            out.flush();
            s.setSoTimeout(0);
            String who = (tls != null ? "wss " : "ws ") + s.getInetAddress().getHostAddress();
            WsClient c = new WsClient(who, s, out);
            hub.add(c);
            log.log("WebSocket 已連線：" + who);
            readFrames(in, c); // 一直讀到對方關閉
            c.close();
            log.log("WebSocket 已中斷：" + who);
        } catch (Exception e) {
            try { s.close(); } catch (IOException ignored) {}
        }
    }

    private static String query(String path, String name) {
        int q = path.indexOf('?');
        if (q < 0) return null;
        for (String kv : path.substring(q + 1).split("&")) {
            int e = kv.indexOf('=');
            String n = e < 0 ? kv : kv.substring(0, e);
            if (n.equals(name)) {
                try { return URLDecoder.decode(e < 0 ? "" : kv.substring(e + 1), "UTF-8"); } catch (Exception ex) { return null; }
            }
        }
        return null;
    }

    private void page(OutputStream out, String k) throws IOException {
        boolean ok = token == null || token.isEmpty() || token.equals(k);
        String html = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
                + "<title>行車感測器傳送</title><body style='font:18px system-ui;max-width:36em;margin:2em auto;padding:0 1em'>"
                + "<h2>✅ 已連到手機</h2><p>" + (tls != null
                    ? "這個加密連線（wss）的憑證已被瀏覽器信任。現在可以關掉這一頁，回到行車記錄器按「連接手機（區域網路）」。"
                    : "這是未加密連線（ws）。HTTPS 的行車記錄器網頁不能直接用它，請改用手機畫面上的 https 網址。")
                + "</p>" + (ok ? "" : "<p style='color:#b00'>網址裡的配對碼不對或沒有帶，請照手機畫面上的網址輸入。</p>") + "</body>";
        byte[] b = html.getBytes(StandardCharsets.UTF_8);
        out.write(("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: " + b.length
                + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        out.write(b);
        out.flush();
    }

    private static void readFully(InputStream in, byte[] b) throws IOException {
        int n = 0;
        while (n < b.length) { int r = in.read(b, n, b.length - n); if (r < 0) throw new IOException("eof"); n += r; }
    }

    /** 讀掉筆電送來的訊框（目前不需要內容）；收到 close 或連線中斷就結束 */
    private static void readFrames(InputStream in, WsClient c) throws IOException {
        byte[] hdr = new byte[2];
        while (c.isOpen()) {
            readFully(in, hdr);
            int op = hdr[0] & 0x0f;
            long len = hdr[1] & 0x7f;
            if (len == 126) { byte[] e = new byte[2]; readFully(in, e); len = ((e[0] & 0xff) << 8) | (e[1] & 0xff); }
            else if (len == 127) { byte[] e = new byte[8]; readFully(in, e); len = 0; for (byte x : e) len = (len << 8) | (x & 0xff); }
            if ((hdr[1] & 0x80) != 0) { byte[] m = new byte[4]; readFully(in, m); }
            if (len > 1 << 20) throw new IOException("frame too big");
            byte[] payload = new byte[(int) len];
            readFully(in, payload);
            if (op == 0x8) return;
        }
    }

    static final class WsClient extends LineClient {
        private final Socket socket;
        private final OutputStream out;
        WsClient(String name, Socket socket, OutputStream out) { super(name); this.socket = socket; this.out = out; }

        @Override protected void writeLine(String line) throws IOException {
            byte[] p = line.getBytes(StandardCharsets.UTF_8);
            ByteArrayOutputStream f = new ByteArrayOutputStream(p.length + 4);
            f.write(0x81);
            if (p.length < 126) f.write(p.length);
            else { f.write(126); f.write(p.length >> 8); f.write(p.length & 0xff); }
            f.write(p, 0, p.length);
            out.write(f.toByteArray());
            out.flush();
        }

        @Override protected void closeTransport() {
            try { socket.close(); } catch (IOException ignored) {}
        }
    }
}
