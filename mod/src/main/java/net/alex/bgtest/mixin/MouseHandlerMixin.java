package net.alex.bgtest.mixin;

import net.alex.bgtest.BgTestFlags;
import net.alex.bgtest.BgTestMouse;
import net.minecraft.client.Minecraft;
import net.minecraft.client.MouseHandler;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Hidden launch: the game never grabs the mouse. A grab disables and confines the desktop cursor to the (invisible)
 * window and moves it on release, which would take the mouse away from whoever sits at the computer. Agents turn the
 * camera by setting the rotation, not by mouse movement. {@link BgTestMouse} feeds the private GLFW callbacks.
 */
@Mixin(MouseHandler.class)
abstract class MouseHandlerMixin implements BgTestMouse {
    @Shadow
    @Final
    private Minecraft minecraft;

    @Shadow
    private void onPress(long windowPointer, int button, int action, int modifiers) {
        throw new AssertionError();
    }

    @Shadow
    private void onMove(long windowPointer, double xpos, double ypos) {
        throw new AssertionError();
    }

    @Inject(method = "grabMouse", at = @At("HEAD"), cancellable = true)
    private void bgtest$neverGrab(CallbackInfo ci) {
        if (BgTestFlags.HIDDEN) {
            ci.cancel();
        }
    }

    @Override
    public void bgtest$moveTo(double x, double y) {
        onMove(minecraft.getWindow().getWindow(), x, y);
    }

    @Override
    public void bgtest$button(int button, int action) {
        onPress(minecraft.getWindow().getWindow(), button, action, 0);
    }
}
