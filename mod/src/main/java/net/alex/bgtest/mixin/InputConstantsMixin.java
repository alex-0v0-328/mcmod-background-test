package net.alex.bgtest.mixin;

import com.mojang.blaze3d.platform.InputConstants;
import net.alex.bgtest.BgTestFlags;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Hidden launch: the shared cursor switch does nothing, so neither the game nor a mod that calls it directly (FTB
 * Quests does on joining a world) can disable, confine or move the desktop cursor.
 */
@Mixin(InputConstants.class)
abstract class InputConstantsMixin {
    @Inject(method = "grabOrReleaseMouse", at = @At("HEAD"), cancellable = true)
    private static void bgtest$leaveCursor(long window, int cursorValue, double x, double y, CallbackInfo ci) {
        if (BgTestFlags.HIDDEN) {
            ci.cancel();
        }
    }
}
