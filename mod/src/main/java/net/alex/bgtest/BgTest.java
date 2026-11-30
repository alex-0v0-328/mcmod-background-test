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
import net.neoforged.fml.common.Mod;
import net.neoforged.neoforge.client.event.ScreenEvent;
import net.neoforged.neoforge.common.NeoForge;

/**
 * Client entry point: with {@link BgTestFlags#WORLD} set, the first title screen creates and joins a fresh survival
 * world with commands allowed, straight through the world-open flow, so no menu is clicked and the game language does
 * not matter.
 */
@Mod(value = BgTest.ID, dist = Dist.CLIENT)
public final class BgTest {
    public static final String ID = "bgtest";

    private static boolean worldRequested;

    public BgTest() {
        if (!BgTestFlags.WORLD.isEmpty()) {
            NeoForge.EVENT_BUS.addListener(BgTest::onScreenOpening);
        }
    }

    private static void onScreenOpening(ScreenEvent.Opening event) {
        if (worldRequested || !(event.getNewScreen() instanceof TitleScreen)) {
            return;
        }
        worldRequested = true;
        Minecraft minecraft = Minecraft.getInstance();
        minecraft.execute(() -> createWorld(minecraft));
    }

    private static void createWorld(Minecraft minecraft) {
        long seed = BgTestFlags.SEED != null ? BgTestFlags.SEED : RandomSource.create().nextLong();
        LevelSettings settings = new LevelSettings(BgTestFlags.WORLD, GameType.SURVIVAL, false, Difficulty.NORMAL, true,
                new GameRules(), WorldDataConfiguration.DEFAULT);
        minecraft.createWorldOpenFlows().createFreshLevel(BgTestFlags.WORLD, settings, new WorldOptions(seed, true, false),
                WorldPresets::createNormalWorldDimensions, new TitleScreen());
    }
}
