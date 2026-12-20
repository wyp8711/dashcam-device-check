package tw.dashcam.sensorbridge;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/** 所有接收端的清單；感測器資料從這裡廣播出去。 */
public final class Hub {
    private final List<LineClient> clients = new CopyOnWriteArrayList<>();
    private volatile String greeting;

    /** 新接收端連上時先送這行（例如最近一次定位），筆電不用等下一筆 */
    public void setGreeting(String s) { greeting = s; }

    public void add(LineClient c) {
        clients.add(c);
        c.start(() -> clients.remove(c));
        String g = greeting;
        if (g != null) c.send(g);
    }

    public void broadcast(String line) {
        for (LineClient c : clients) c.send(line);
    }

    public int count() { return clients.size(); }

    public String names() {
        StringBuilder b = new StringBuilder();
        for (LineClient c : clients) { if (b.length() > 0) b.append('、'); b.append(c.name); }
        return b.toString();
    }

    public void closeAll() {
        for (LineClient c : clients) c.close();
        clients.clear();
    }
}
