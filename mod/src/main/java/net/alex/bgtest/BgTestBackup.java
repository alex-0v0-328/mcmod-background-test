package net.alex.bgtest;

/**
 * The backup question shown before a kept world opens (a modded world counts as experimental), added to
 * {@code BackupConfirmScreen} by its mixin: answered "load without a backup", as a player who knows the world would.
 */
public interface BgTestBackup {
    void bgtest$proceedWithoutBackup();
}
