package net.alex.bgtest;

/**
 * Launch switches the bgtest launcher passes as system properties. Kept free of game classes so the mixins can read
 * it while the window is still being built.
 * <ul>
 *   <li>{@code bgtest.hidden=true}: the window is created hidden and unfocused, and the game never grabs the mouse.</li>
 *   <li>{@code bgtest.world=<folder>}: once the title screen opens, join that singleplayer world, creating it first
 *   (survival, commands on, seed from {@code bgtest.seed}) when the save does not exist; a kept save ignores the
 *   seed.</li>
 * </ul>
 * Without them the mod does nothing.
 */
public final class BgTestFlags {
    public static final boolean HIDDEN = Boolean.getBoolean("bgtest.hidden");
    public static final String WORLD = System.getProperty("bgtest.world", "").strip();
    public static final Long SEED = Long.getLong("bgtest.seed");

    private BgTestFlags() {
    }
}
