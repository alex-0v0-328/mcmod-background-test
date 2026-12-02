package net.alex.bgtest.mixin;

import net.alex.bgtest.BgTestMessages;
import net.minecraft.client.gui.Gui;
import net.minecraft.network.chat.Component;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Hands every action bar, title and subtitle text to {@link BgTestMessages}. */
@Mixin(Gui.class)
abstract class GuiMixin {
    @Inject(method = "setOverlayMessage", at = @At("HEAD"))
    private void bgtest$actionBar(Component component, boolean animateColor, CallbackInfo ci) {
        BgTestMessages.record("actionbar", component);
    }

    @Inject(method = "setTitle", at = @At("HEAD"))
    private void bgtest$title(Component title, CallbackInfo ci) {
        BgTestMessages.record("title", title);
    }

    @Inject(method = "setSubtitle", at = @At("HEAD"))
    private void bgtest$subtitle(Component subtitle, CallbackInfo ci) {
        BgTestMessages.record("subtitle", subtitle);
    }
}
