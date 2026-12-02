package net.alex.bgtest.mixin;

import net.alex.bgtest.BgTestBackup;
import net.minecraft.client.gui.screens.BackupConfirmScreen;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;

/** Lets {@link BgTestBackup} answer the backup question without a click. */
@Mixin(BackupConfirmScreen.class)
abstract class BackupConfirmScreenMixin implements BgTestBackup {
    @Shadow
    @Final
    protected BackupConfirmScreen.Listener onProceed;

    @Override
    public void bgtest$proceedWithoutBackup() {
        onProceed.proceed(false, false);
    }
}
