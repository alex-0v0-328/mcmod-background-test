package net.alex.bgtest;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;

/**
 * The last action bar, title and subtitle texts the HUD was given, numbered in arrival order and stamped with the
 * client game time, so an agent can read a short-lived message after the fact instead of catching it in a screenshot.
 * Fed by the {@code Gui} mixin on the render thread; read by {@code bgtest.messages}.
 */
public final class BgTestMessages {
    private static final int KEEP = 100;
    private static final Deque<Entry> ENTRIES = new ArrayDeque<>();
    private static long next = 1;

    public record Entry(long seq, String kind, String text, long gameTime) {
    }

    private BgTestMessages() {
    }

    public static void record(String kind, Component text) {
        if (!BgTestFlags.HIDDEN || text == null) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        long gameTime = minecraft.level != null ? minecraft.level.getGameTime() : -1;
        synchronized (ENTRIES) {
            ENTRIES.addLast(new Entry(next++, kind, text.getString(), gameTime));
            while (ENTRIES.size() > KEEP) {
                ENTRIES.removeFirst();
            }
        }
    }

    /** The kept entries whose number is above {@code since}, oldest first. */
    public static List<Entry> since(long since) {
        synchronized (ENTRIES) {
            List<Entry> out = new ArrayList<>();
            for (Entry entry : ENTRIES) {
                if (entry.seq() > since) {
                    out.add(entry);
                }
            }
            return out;
        }
    }
}
