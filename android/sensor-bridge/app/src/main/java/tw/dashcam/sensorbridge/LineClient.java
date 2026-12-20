package tw.dashcam.sensorbridge;

import java.io.IOException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;

/**
 * 一個已連上的接收端（藍牙或 WebSocket）。每個接收端有自己的寫入執行緒與佇列，
 * 慢的接收端塞滿時只丟它自己的舊資料，不會拖慢感測器或其他接收端。
 */
public abstract class LineClient {
    public final String name;
    private final BlockingQueue<String> queue = new ArrayBlockingQueue<>(200);
    private volatile boolean open = true;
    private Thread writer;
    private Runnable onClosed;

    protected LineClient(String name) { this.name = name; }

    protected abstract void writeLine(String line) throws IOException;
    protected abstract void closeTransport();

    public void start(Runnable onClosed) {
        this.onClosed = onClosed;
        writer = new Thread(() -> {
            try {
                while (open) {
                    String s = queue.take();
                    writeLine(s);
                }
            } catch (InterruptedException | IOException ignored) {
            } finally {
                close();
            }
        }, "writer-" + name);
        writer.start();
    }

    public void send(String line) {
        if (!open) return;
        while (!queue.offer(line)) queue.poll(); // 佇列滿了就丟最舊的
    }

    public boolean isOpen() { return open; }

    public void close() {
        Runnable cb;
        synchronized (this) {
            if (!open) return;
            open = false;
            cb = onClosed;
        }
        closeTransport();
        if (writer != null && writer != Thread.currentThread()) writer.interrupt();
        if (cb != null) cb.run();
    }
}
