package net.alex.bgtest.mixin;

import com.mojang.blaze3d.platform.Window;
import net.alex.bgtest.BgTestFlags;
import org.lwjgl.glfw.GLFW;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Hidden launch: the window is created invisible and unfocused, so it never shows on the desktop or takes focus.
 * The hints only reach a window the game creates itself, so the launcher turns the loader's early window off
 * ({@code earlyWindowControl = false}); a window that was shown anyway is hidden again once built. Fullscreen is
 * refused: it would put the window on top of the desktop.
 */
@Mixin(Window.class)
abstract class WindowMixin {
    @Inject(method = "toggleFullScreen", at = @At("HEAD"), cancellable = true)
    private void bgtest$neverFullscreen(CallbackInfo ci) {
        if (BgTestFlags.HIDDEN) {
            ci.cancel();
        }
    }

    @Inject(method = "<init>", at = @At(value = "INVOKE",
            target = "Lnet/neoforged/fml/loading/ImmediateWindowHandler;setupMinecraftWindow"))
    private void bgtest$createHidden(CallbackInfo ci) {
        if (BgTestFlags.HIDDEN) {
            GLFW.glfwWindowHint(GLFW.GLFW_VISIBLE, GLFW.GLFW_FALSE);
            GLFW.glfwWindowHint(GLFW.GLFW_FOCUSED, GLFW.GLFW_FALSE);
            GLFW.glfwWindowHint(GLFW.GLFW_FOCUS_ON_SHOW, GLFW.GLFW_FALSE);
        }
    }

    @Inject(method = "<init>", at = @At("RETURN"))
    private void bgtest$stayHidden(CallbackInfo ci) {
        if (BgTestFlags.HIDDEN) {
            GLFW.glfwHideWindow(((Window) (Object) this).getWindow());
        }
    }
}
