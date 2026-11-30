package net.alex.bgtest.mixin;

import net.alex.bgtest.BgTestFlags;
import net.minecraft.client.MouseHandler;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Hidden launch: the game never grabs the mouse. A grab disables and confines the desktop cursor to the (invisible)
 * window and moves it on release, which would take the mouse away from whoever sits at the computer. Agents turn the
 * camera by setting the rotation, not by mouse movement.
 */
@Mixin(MouseHandler.class)
abstract class MouseHandlerMixin {
    @Inject(method = "grabMouse", at = @At("HEAD"), cancellable = true)
    private void bgtest$neverGrab(CallbackInfo ci) {
        if (BgTestFlags.HIDDEN) {
            ci.cancel();
        }
    }
}
