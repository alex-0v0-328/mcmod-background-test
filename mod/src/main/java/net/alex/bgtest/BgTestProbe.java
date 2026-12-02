package net.alex.bgtest;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.mojang.serialization.JsonOps;
import dev.mcpfabric.bridge.Json;
import dev.mcpfabric.bridge.MainThread;
import dev.mcpfabric.bridge.RpcContext;
import dev.mcpfabric.bridge.RpcException;
import java.util.List;
import java.util.UUID;
import net.minecraft.client.Minecraft;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.CollectionTag;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.NbtOps;
import net.minecraft.nbt.Tag;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.TooltipFlag;
import net.neoforged.neoforge.attachment.AttachmentHolder;
import net.neoforged.neoforge.server.ServerLifecycleHooks;

/**
 * Read-only bridge methods for checks that would otherwise need a screenshot or a chain of invoke calls:
 * <ul>
 *   <li>{@code bgtest.time}: the overworld day ({@code dayTime / 24000}), day time, game time, server tick count and
 *   whether a tick sprint runs; the launcher's {@code advance} waits on it.</li>
 *   <li>{@code bgtest.item}: one stack of the player (main hand, off hand or an inventory index) with its data
 *   components from the server (the ones that differ from the item's defaults), the player's dimension and position,
 *   and on request its tooltip lines as the client builds them (mod lines included).</li>
 *   <li>{@code bgtest.nbt}: an entity's saved NBT (the player by default) as JSON. Without {@code path} only the
 *   top-level keys and the NeoForge attachments come back; {@code path} picks a part, keys separated by '/'.</li>
 * </ul>
 */
final class BgTestProbe {
    private static final long TIMEOUT_MS = 10_000;

    private BgTestProbe() {
    }

    static JsonElement time(RpcContext ctx) throws RpcException {
        MinecraftServer server = server();
        return MainThread.call(server, TIMEOUT_MS, () -> {
            ServerLevel overworld = server.overworld();
            JsonObject out = Json.obj();
            out.addProperty("day", overworld.getDayTime() / 24_000L);
            out.addProperty("dayTime", overworld.getDayTime());
            out.addProperty("gameTime", overworld.getGameTime());
            out.addProperty("tickCount", server.getTickCount());
            out.addProperty("sprinting", server.tickRateManager().isSprinting());
            // A pause screen on the integrated server stops every tick, sprints included.
            out.addProperty("paused", server.isPaused());
            return out;
        });
    }

    static JsonElement item(RpcContext ctx) throws RpcException {
        JsonElement slotParam = ctx.params().get("slot");
        String slot = slotParam == null || slotParam.isJsonNull() ? "mainhand" : slotParam.getAsString();
        boolean tooltip = ctx.optBool("tooltip", false);
        boolean advanced = ctx.optBool("advanced", false);
        MinecraftServer server = server();
        JsonObject out = MainThread.call(server, TIMEOUT_MS, () -> {
            ServerPlayer player = player(server);
            ItemStack stack = stack(player, slot);
            JsonObject entry = Json.obj();
            entry.addProperty("slot", slot);
            entry.addProperty("dimension", player.level().dimension().location().toString());
            JsonObject pos = Json.obj();
            pos.addProperty("x", player.getX());
            pos.addProperty("y", player.getY());
            pos.addProperty("z", player.getZ());
            entry.add("pos", pos);
            entry.add("item", BgTestRpc.item(stack));
            entry.add("data", BgTestRpc.itemData(stack, server.registryAccess()));
            return entry;
        });
        if (tooltip) {
            Minecraft minecraft = Minecraft.getInstance();
            out.add("tooltip", MainThread.call(minecraft, TIMEOUT_MS, () -> {
                if (minecraft.player == null) {
                    throw RpcException.badRequest("no client player: join a world first");
                }
                ItemStack stack = stack(minecraft.player, slot);
                JsonArray lines = new JsonArray();
                List<Component> tooltipLines = stack.getTooltipLines(Item.TooltipContext.of(minecraft.level), minecraft.player,
                        advanced ? TooltipFlag.ADVANCED : TooltipFlag.NORMAL);
                for (Component line : tooltipLines) {
                    lines.add(line.getString());
                }
                return lines;
            }));
        }
        return out;
    }

    static JsonElement nbt(RpcContext ctx) throws RpcException {
        String target = ctx.optString("target", "$player");
        String path = ctx.optString("path", "");
        MinecraftServer server = server();
        return MainThread.call(server, TIMEOUT_MS, () -> {
            Entity entity = entity(server, target);
            Tag tag = entity.saveWithoutId(new CompoundTag());
            for (String key : path.split("/")) {
                if (key.isEmpty()) {
                    continue;
                }
                if (tag instanceof CompoundTag compound && compound.contains(key)) {
                    tag = compound.get(key);
                } else if (tag instanceof CollectionTag<?> list && key.matches("\\d+") && Integer.parseInt(key) < list.size()) {
                    tag = list.get(Integer.parseInt(key));
                } else {
                    throw RpcException.badRequest("no \"" + key + "\" on the way to " + path
                            + (tag instanceof CompoundTag compound ? "; keys there: " + String.join(", ", compound.getAllKeys()) : ""));
                }
            }
            JsonObject out = Json.obj();
            out.addProperty("entity", BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString());
            out.addProperty("uuid", entity.getStringUUID());
            if (path.isEmpty() && tag instanceof CompoundTag compound) {
                // A whole player is long (inventory, attributes, recipes): its keys and the attachments come first.
                JsonArray keys = new JsonArray();
                compound.getAllKeys().stream().sorted().forEach(keys::add);
                out.add("keys", keys);
                Tag attachments = compound.get(AttachmentHolder.ATTACHMENTS_NBT_KEY);
                out.add("attachments", attachments == null ? JsonNull.INSTANCE : json(attachments));
            } else {
                out.addProperty("path", path);
                out.add("nbt", json(tag));
            }
            return out;
        });
    }

    private static JsonElement json(Tag tag) {
        return BgTestRpc.exactJson(NbtOps.INSTANCE.convertTo(JsonOps.INSTANCE, tag));
    }

    private static MinecraftServer server() throws RpcException {
        MinecraftServer server = ServerLifecycleHooks.getCurrentServer();
        if (server == null || !server.isRunning()) {
            throw RpcException.badRequest("no server runs: join a world first");
        }
        return server;
    }

    private static ServerPlayer player(MinecraftServer server) throws RpcException {
        List<ServerPlayer> players = server.getPlayerList().getPlayers();
        if (players.isEmpty()) {
            throw RpcException.badRequest("no player in the world");
        }
        return players.getFirst();
    }

    private static Entity entity(MinecraftServer server, String target) throws RpcException {
        if (target.equals("$player")) {
            return player(server);
        }
        UUID uuid;
        try {
            uuid = UUID.fromString(target);
        } catch (IllegalArgumentException e) {
            throw RpcException.badRequest("target is $player or an entity uuid");
        }
        for (ServerLevel level : server.getAllLevels()) {
            Entity entity = level.getEntity(uuid);
            if (entity != null) {
                return entity;
            }
        }
        throw RpcException.badRequest("no loaded entity " + target);
    }

    private static ItemStack stack(Player player, String slot) throws RpcException {
        return switch (slot) {
            case "mainhand" -> player.getMainHandItem();
            case "offhand" -> player.getOffhandItem();
            default -> {
                int index;
                try {
                    index = Integer.parseInt(slot);
                } catch (NumberFormatException e) {
                    throw RpcException.badRequest("slot is mainhand, offhand or an inventory index (0-8 hotbar, 9-35 main, 36-39 armor, 40 off hand)");
                }
                if (index < 0 || index >= player.getInventory().getContainerSize()) {
                    throw RpcException.badRequest("inventory index " + index + " is outside 0-" + (player.getInventory().getContainerSize() - 1));
                }
                yield player.getInventory().getItem(index);
            }
        };
    }
}
