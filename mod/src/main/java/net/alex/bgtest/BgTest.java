package net.alex.bgtest;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.util.RandomSource;
import net.minecraft.world.Difficulty;
import net.minecraft.world.level.GameRules;
import net.minecraft.world.level.GameType;
import net.minecraft.world.level.LevelSettings;
import net.minecraft.world.level.WorldDataConfiguration;
import net.minecraft.world.level.levelgen.WorldOptions;
import net.minecraft.world.level.levelgen.presets.WorldPresets;
import net.neoforged.api.distmarker.Dist;
import net.neoforged.fml.ModList;
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.common.NeoForge;
import org.lwjgl.glfw.GLFW;

/**
 * Client entry point: with {@link BgTestFlags#WORLD} set, that world is joined straight through the world-open flow
 * (created first, survival with commands allowed, when the save does not exist yet), so no menu is clicked and the game
 * language does not matter. With MCPFabric loaded, {@link BgTestRpc} adds its input and invoke methods. It waits
 * until the title screen has stood for {@link #SETTLE_TICKS} ticks with no loading overlay, as a player's click would:
 * other mods finish their own client setup on the first ticks (Inventory Profiles Next crashes when a world loads
 * before that).
 */
@Mod(value = BgTest.ID, dist = Dist.CLIENT)
public final class BgTest {
    public static final String ID = "bgtest";
    private static final int SETTLE_TICKS = 20;

    private static boolean worldRequested;
    private static int titleTicks;

    public BgTest() {
        if (BgTestFlags.HIDDEN) {
            NeoForge.EVENT_BUS.addListener(BgTest::freeCursor);
            if (ModList.get().isLoaded("mcpfabric")) {
                NeoForge.EVENT_BUS.addListener((ClientTickEvent.Pre event) -> BgTestRpc.tryRegister());
                NeoForge.EVENT_BUS.addListener((ClientTickEvent.Post event) -> BgTestRpc.releaseHeld());
            }
        }
        if (!BgTestFlags.WORLD.isEmpty()) {
            NeoForge.EVENT_BUS.addListener(BgTest::onClientTick);
        }
    }

    /** A mod calling GLFW itself can still disable the cursor; it gets the normal cursor back on the next tick. */
    private static void freeCursor(ClientTickEvent.Pre event) {
        long window = Minecraft.getInstance().getWindow().getWindow();
        if (GLFW.glfwGetInputMode(window, GLFW.GLFW_CURSOR) != GLFW.GLFW_CURSOR_NORMAL) {
            GLFW.glfwSetInputMode(window, GLFW.GLFW_CURSOR, GLFW.GLFW_CURSOR_NORMAL);
        }
    }

    private static void onClientTick(ClientTickEvent.Post event) {
        if (worldRequested) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (!(minecraft.screen instanceof TitleScreen) || minecraft.getOverlay() != null) {
            titleTicks = 0;
            return;
        }
        if (++titleTicks >= SETTLE_TICKS) {
            worldRequested = true;
            createWorld(minecraft);
        }
    }

    private static void createWorld(Minecraft minecraft) {
        if (minecraft.getLevelSource().levelExists(BgTestFlags.WORLD)) {
            minecraft.createWorldOpenFlows().openWorld(BgTestFlags.WORLD, () -> minecraft.setScreen(new TitleScreen()));
            // The compatibility check runs inside openWorld: modded world generation counts as experimental, so the
            // world stops there at the backup question.
            if (minecraft.screen instanceof BgTestBackup backup) {
                backup.bgtest$proceedWithoutBackup();
            }
            return;
        }
        long seed = BgTestFlags.SEED != null ? BgTestFlags.SEED : RandomSource.create().nextLong();
        LevelSettings settings = new LevelSettings(BgTestFlags.WORLD, GameType.SURVIVAL, false, Difficulty.NORMAL, true,
                new GameRules(), WorldDataConfiguration.DEFAULT);
        minecraft.createWorldOpenFlows().createFreshLevel(BgTestFlags.WORLD, settings, new WorldOptions(seed, true, false),
                WorldPresets::createNormalWorldDimensions, new TitleScreen());
    }
}
