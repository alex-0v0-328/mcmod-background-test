package net.alex.bgtest;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.mojang.blaze3d.platform.InputConstants;
import com.mojang.blaze3d.platform.Window;
import com.mojang.serialization.DataResult;
import com.mojang.serialization.JsonOps;
import dev.mcpfabric.McpFabric;
import dev.mcpfabric.bridge.Json;
import dev.mcpfabric.bridge.MainThread;
import dev.mcpfabric.bridge.RpcContext;
import dev.mcpfabric.bridge.RpcException;
import dev.mcpfabric.bridge.RpcRouter;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executor;
import net.minecraft.client.KeyMapping;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.core.HolderLookup;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.neoforged.neoforge.client.settings.KeyModifier;
import net.neoforged.neoforge.server.ServerLifecycleHooks;
import org.lwjgl.glfw.GLFW;

/**
 * Bridge methods for what MCPFabric cannot do, registered on its router (same port and token):
 * <ul>
 *   <li>{@code bgtest.key}: a key press by key mapping or key name, through {@code KeyboardHandler} as GLFW delivers
 *   it, so mod key handlers and NeoForge input events fire; held {@code ticks} client ticks, then released.</li>
 *   <li>{@code bgtest.click}: a mouse click at GUI coordinates through {@code MouseHandler}, so NeoForge screen events
 *   fire and overlays such as JEI see it; container clicks and {@code click_widget} skip them.</li>
 *   <li>{@code bgtest.screen}: the open screen's slots and widgets with their GUI coordinates.</li>
 *   <li>{@code bgtest.invoke}: a method call or field read on the server or render thread, by class name or on a
 *   token ({@code $player}, {@code $server}, {@code $level}, {@code $menu}, {@code $screen}, {@code $minecraft},
 *   {@code $last}); faster than a debugger round trip and needs no breakpoint. Item stacks come back with their
 *   full data components.</li>
 *   <li>{@code bgtest.messages}: the action bar, title and subtitle texts {@link BgTestMessages} kept.</li>
 * </ul>
 * {@link BgTestProbe} adds the read-only time, item and NBT methods.
 * Loaded only when MCPFabric is.
 */
final class BgTestRpc {
    private static final long TIMEOUT_MS = 10_000;
    private static final long MAX_TIMEOUT_MS = 120_000;
    private static final java.math.BigDecimal MAX_EXACT = java.math.BigDecimal.valueOf(9_007_199_254_740_991L);
    private static final int MAX_TEXT = 4_000;
    private static final Map<InputConstants.Key, Integer> HELD = new LinkedHashMap<>();

    private static boolean registered;
    private static Object last;

    private BgTestRpc() {
    }

    /** Registers the methods once MCPFabric's router exists; called every client tick until it does. */
    static void tryRegister() {
        if (registered) {
            return;
        }
        RpcRouter router = McpFabric.router();
        if (router == null) {
            return;
        }
        router.register("bgtest.key", BgTestRpc::key);
        router.register("bgtest.click", BgTestRpc::click);
        router.register("bgtest.screen", BgTestRpc::screen);
        router.register("bgtest.invoke", BgTestRpc::invoke);
        router.register("bgtest.messages", BgTestRpc::messages);
        router.register("bgtest.time", BgTestProbe::time);
        router.register("bgtest.item", BgTestProbe::item);
        router.register("bgtest.nbt", BgTestProbe::nbt);
        registered = true;
    }

    /** Releases held keys whose ticks ran out; runs on the render thread after each client tick. */
    static void releaseHeld() {
        if (HELD.isEmpty()) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        for (Iterator<Map.Entry<InputConstants.Key, Integer>> it = HELD.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<InputConstants.Key, Integer> entry = it.next();
            if (entry.getValue() <= 1) {
                it.remove();
                press(minecraft, entry.getKey(), GLFW.GLFW_RELEASE);
            } else {
                entry.setValue(entry.getValue() - 1);
            }
        }
    }

    //region Key

    private static JsonElement key(RpcContext ctx) throws RpcException {
        String name = ctx.getString("key");
        int ticks = ctx.optInt("ticks", 2);
        Minecraft minecraft = Minecraft.getInstance();
        return MainThread.call(minecraft, TIMEOUT_MS, () -> {
            InputConstants.Key key = resolveKey(minecraft, name);
            Integer held = HELD.remove(key);
            if (held != null) {
                press(minecraft, key, GLFW.GLFW_RELEASE);
            }
            press(minecraft, key, GLFW.GLFW_PRESS);
            if (ticks <= 0) {
                press(minecraft, key, GLFW.GLFW_RELEASE);
            } else {
                HELD.put(key, ticks);
            }
            JsonObject out = Json.obj();
            out.addProperty("key", key.getName());
            out.addProperty("heldTicks", Math.max(ticks, 0));
            out.addProperty("screen", screenName(minecraft.screen));
            return out;
        });
    }

    private static InputConstants.Key resolveKey(Minecraft minecraft, String name) throws RpcException {
        for (KeyMapping mapping : minecraft.options.keyMappings) {
            if (mapping.getName().equals(name)) {
                if (mapping.isUnbound()) {
                    throw RpcException.badRequest(name + " is not bound to a key");
                }
                if (mapping.getKeyModifier() != KeyModifier.NONE) {
                    throw RpcException.badRequest(name + " needs " + mapping.getKeyModifier()
                            + " held, which a hidden window cannot fake; rebind it or call its handler with invoke");
                }
                return mapping.getKey();
            }
        }
        try {
            return InputConstants.getKey(name);
        } catch (IllegalArgumentException e) {
            throw RpcException.badRequest("unknown key \"" + name
                    + "\": give a key mapping name (key.inventory) or a key name (key.keyboard.b, key.mouse.right)");
        }
    }

    private static void press(Minecraft minecraft, InputConstants.Key key, int action) {
        long window = minecraft.getWindow().getWindow();
        switch (key.getType()) {
            case MOUSE -> ((BgTestMouse) minecraft.mouseHandler).bgtest$button(key.getValue(), action);
            case SCANCODE -> minecraft.keyboardHandler.keyPress(window, GLFW.GLFW_KEY_UNKNOWN, key.getValue(), action, 0);
            case KEYSYM -> minecraft.keyboardHandler.keyPress(window, key.getValue(), 0, action, 0);
        }
    }

    //endregion

    //region Click and screen

    private static JsonElement click(RpcContext ctx) throws RpcException {
        double x = ctx.getDouble("x");
        double y = ctx.getDouble("y");
        int button = ctx.optInt("button", 0);
        String action = ctx.optString("action", "click");
        if (!List.of("click", "press", "release", "move").contains(action)) {
            throw RpcException.badRequest("action must be click, press, release or move");
        }
        Minecraft minecraft = Minecraft.getInstance();
        return MainThread.call(minecraft, TIMEOUT_MS, () -> {
            Window window = minecraft.getWindow();
            BgTestMouse mouse = (BgTestMouse) minecraft.mouseHandler;
            String before = screenName(minecraft.screen);
            mouse.bgtest$moveTo(x * window.getScreenWidth() / window.getGuiScaledWidth(),
                    y * window.getScreenHeight() / window.getGuiScaledHeight());
            if (action.equals("click") || action.equals("press")) {
                mouse.bgtest$button(button, GLFW.GLFW_PRESS);
            }
            if (action.equals("click") || action.equals("release")) {
                mouse.bgtest$button(button, GLFW.GLFW_RELEASE);
            }
            JsonObject out = Json.obj();
            out.addProperty("screenBefore", before);
            out.addProperty("screen", screenName(minecraft.screen));
            if (minecraft.player != null) {
                out.add("carried", item(minecraft.player.containerMenu.getCarried()));
            }
            return out;
        });
    }

    private static JsonElement screen(RpcContext ctx) throws RpcException {
        boolean components = ctx.optBool("components", false);
        Minecraft minecraft = Minecraft.getInstance();
        return MainThread.call(minecraft, TIMEOUT_MS, () -> {
            Screen screen = minecraft.screen;
            JsonObject out = Json.obj();
            out.addProperty("screen", screenName(screen));
            out.addProperty("guiWidth", minecraft.getWindow().getGuiScaledWidth());
            out.addProperty("guiHeight", minecraft.getWindow().getGuiScaledHeight());
            if (screen == null) {
                return out;
            }
            out.addProperty("title", screen.getTitle().getString());
            if (screen instanceof AbstractContainerScreen<?> container) {
                int left = container.getGuiLeft();
                int top = container.getGuiTop();
                out.addProperty("left", left);
                out.addProperty("top", top);
                out.addProperty("width", container.getXSize());
                out.addProperty("height", container.getYSize());
                JsonArray slots = new JsonArray();
                List<Slot> menuSlots = container.getMenu().slots;
                for (int i = 0; i < menuSlots.size(); i++) {
                    Slot slot = menuSlots.get(i);
                    JsonObject entry = Json.obj();
                    entry.addProperty("slot", i);
                    entry.addProperty("x", left + slot.x + 8);
                    entry.addProperty("y", top + slot.y + 8);
                    entry.addProperty("active", slot.isActive());
                    entry.addProperty("container", slot.container.getClass().getSimpleName());
                    if (slot.hasItem()) {
                        entry.add("item", item(slot.getItem()));
                        if (components) {
                            entry.add("data", itemData(slot.getItem(), clientRegistries(minecraft)));
                        }
                    }
                    slots.add(entry);
                }
                out.add("slots", slots);
                out.add("carried", item(container.getMenu().getCarried()));
            }
            JsonArray widgets = new JsonArray();
            for (GuiEventListener child : screen.children()) {
                if (child instanceof AbstractWidget widget) {
                    JsonObject entry = Json.obj();
                    entry.addProperty("type", widget.getClass().getSimpleName());
                    entry.addProperty("text", widget.getMessage().getString());
                    entry.addProperty("x", widget.getX() + widget.getWidth() / 2);
                    entry.addProperty("y", widget.getY() + widget.getHeight() / 2);
                    entry.addProperty("width", widget.getWidth());
                    entry.addProperty("height", widget.getHeight());
                    entry.addProperty("active", widget.active && widget.visible);
                    widgets.add(entry);
                }
            }
            out.add("widgets", widgets);
            return out;
        });
    }

    private static String screenName(Screen screen) {
        return screen == null ? null : screen.getClass().getName();
    }

    /** The whole stack as its codec writes it: id, count and every data component that differs from the item's own. */
    static JsonElement itemData(ItemStack stack, HolderLookup.Provider registries) {
        if (stack.isEmpty()) {
            return JsonNull.INSTANCE;
        }
        if (registries == null) {
            return new JsonPrimitive("no registries outside a world");
        }
        DataResult<JsonElement> encoded = ItemStack.CODEC.encodeStart(registries.createSerializationContext(JsonOps.INSTANCE), stack);
        return encoded.result().map(BgTestRpc::exactJson).orElseGet(() -> new JsonPrimitive("cannot encode: "
                + encoded.error().map(DataResult.Error::message).orElse("unknown error")));
    }

    /**
     * The tree with every number a JSON reader would get wrong (longs past 2^53, NaN, infinities) turned into its text,
     * as invoke results are: a random 64-bit token must reach the agent digit for digit.
     */
    static JsonElement exactJson(JsonElement element) {
        if (element instanceof JsonObject object) {
            JsonObject out = new JsonObject();
            for (Map.Entry<String, JsonElement> entry : object.entrySet()) {
                out.add(entry.getKey(), exactJson(entry.getValue()));
            }
            return out;
        }
        if (element instanceof JsonArray array) {
            JsonArray out = new JsonArray();
            for (JsonElement item : array) {
                out.add(exactJson(item));
            }
            return out;
        }
        if (element instanceof JsonPrimitive primitive && primitive.isNumber() && !exactInJson(primitive.getAsNumber())) {
            return new JsonPrimitive(primitive.getAsNumber().toString());
        }
        return element;
    }

    private static HolderLookup.Provider clientRegistries(Minecraft minecraft) {
        return minecraft.level != null ? minecraft.level.registryAccess() : null;
    }

    private static JsonElement messages(RpcContext ctx) throws RpcException {
        long since = ctx.optLong("since", 0);
        JsonArray list = new JsonArray();
        long newest = since;
        for (BgTestMessages.Entry message : BgTestMessages.since(since)) {
            JsonObject entry = Json.obj();
            entry.addProperty("seq", message.seq());
            entry.addProperty("kind", message.kind());
            entry.addProperty("text", message.text());
            entry.addProperty("gameTime", message.gameTime());
            list.add(entry);
            newest = message.seq();
        }
        JsonObject out = Json.obj();
        out.add("messages", list);
        out.addProperty("last", newest);
        return out;
    }

    static JsonElement item(ItemStack stack) {
        if (stack.isEmpty()) {
            return JsonNull.INSTANCE;
        }
        JsonObject out = Json.obj();
        out.addProperty("id", BuiltInRegistries.ITEM.getKey(stack.getItem()).toString());
        out.addProperty("count", stack.getCount());
        out.addProperty("name", stack.getHoverName().getString());
        return out;
    }

    //endregion

    //region Invoke

    private static JsonElement invoke(RpcContext ctx) throws RpcException {
        String side = ctx.optString("side", "server");
        String target = ctx.getString("target");
        JsonArray args = ctx.has("args") && ctx.params().get("args").isJsonArray()
                ? ctx.params().getAsJsonArray("args") : new JsonArray();
        int hash = target.lastIndexOf('#');
        if (hash <= 0 || hash == target.length() - 1) {
            throw RpcException.badRequest("target must be \"pkg.Class#member\" or \"$token#member\"");
        }
        boolean server = switch (side) {
            case "server" -> true;
            case "client" -> false;
            default -> throw RpcException.badRequest("side must be server or client");
        };
        // A long call (a full save) may take longer than the default; the caller's own budget must be larger still.
        long timeoutMs = Math.clamp(ctx.optLong("timeoutMs", TIMEOUT_MS), 1_000L, MAX_TIMEOUT_MS);
        MinecraftServer running = ServerLifecycleHooks.getCurrentServer();
        // A stopping server runs submitted tasks on the calling thread, so it counts as no server.
        if (server && (running == null || !running.isRunning())) {
            throw RpcException.badRequest("no server runs: join a world first");
        }
        Executor executor = server ? running : Minecraft.getInstance();
        String owner = target.substring(0, hash);
        String member = target.substring(hash + 1);
        return MainThread.call(executor, timeoutMs, () -> {
            if (server && !running.isSameThread()) {
                throw RpcException.badRequest("the server stopped before the call ran");
            }
            try {
                Object receiver = owner.startsWith("$") ? token(owner, server) : null;
                Class<?> type = receiver != null ? receiver.getClass()
                        : Class.forName(owner, true, BgTestRpc.class.getClassLoader());
                List<Object> values = new ArrayList<>();
                for (JsonElement arg : args) {
                    values.add(argument(arg, server));
                }
                HolderLookup.Provider registries = server ? ServerLifecycleHooks.getCurrentServer().registryAccess()
                        : clientRegistries(Minecraft.getInstance());
                return describe(call(type, receiver, member, values), registries);
            } catch (RpcException e) {
                throw e;
            } catch (ClassNotFoundException e) {
                throw RpcException.badRequest("no class " + owner);
            } catch (InvocationTargetException e) {
                throw failure(e.getCause());
            } catch (Throwable e) {
                throw failure(e);
            }
        });
    }

    private static Object token(String name, boolean server) throws RpcException {
        Object value;
        if (name.equals("$last")) {
            value = last;
        } else if (server) {
            MinecraftServer minecraftServer = ServerLifecycleHooks.getCurrentServer();
            List<ServerPlayer> players = minecraftServer.getPlayerList().getPlayers();
            ServerPlayer player = players.isEmpty() ? null : players.getFirst();
            value = switch (name) {
                case "$server" -> minecraftServer;
                case "$player" -> player;
                case "$level" -> player != null ? player.serverLevel() : minecraftServer.overworld();
                case "$menu" -> player != null ? player.containerMenu : null;
                default -> throw RpcException.badRequest("server tokens: $server $player $level $menu $last");
            };
        } else {
            Minecraft minecraft = Minecraft.getInstance();
            value = switch (name) {
                case "$minecraft" -> minecraft;
                case "$player" -> minecraft.player;
                case "$level" -> minecraft.level;
                case "$screen" -> minecraft.screen;
                case "$menu" -> minecraft.player != null ? minecraft.player.containerMenu : null;
                default -> throw RpcException.badRequest("client tokens: $minecraft $player $level $screen $menu $last");
            };
        }
        if (value == null) {
            throw RpcException.badRequest(name + " is null right now");
        }
        return value;
    }

    private static Object argument(JsonElement arg, boolean server) throws RpcException {
        if (arg.isJsonNull()) {
            return null;
        }
        if (!arg.isJsonPrimitive()) {
            throw RpcException.badRequest("arguments are numbers, strings, booleans, null or $tokens");
        }
        JsonPrimitive primitive = arg.getAsJsonPrimitive();
        if (primitive.isBoolean()) {
            return primitive.getAsBoolean();
        }
        if (primitive.isNumber()) {
            return primitive.getAsBigDecimal();
        }
        String text = primitive.getAsString();
        return text.startsWith("$") ? token(text, server) : text;
    }

    private static Object call(Class<?> type, Object receiver, String member, List<Object> values) throws Throwable {
        // Declared methods up the class chain (private ones included), then the public ones, which add interface defaults.
        Set<Method> candidates = new LinkedHashSet<>();
        for (Class<?> c = type; c != null; c = c.getSuperclass()) {
            candidates.addAll(Arrays.asList(c.getDeclaredMethods()));
        }
        candidates.addAll(Arrays.asList(type.getMethods()));
        List<String> seen = new ArrayList<>();
        for (Method method : candidates) {
            if (!method.getName().equals(member)) {
                continue;
            }
            seen.add(method.toGenericString());
            if (method.getParameterCount() != values.size() || receiver == null && !Modifier.isStatic(method.getModifiers())) {
                continue;
            }
            Object[] converted = convert(method.getParameterTypes(), values);
            Method callable = converted == null ? null : accessible(method, type);
            if (callable == null) {
                continue;
            }
            Object result = callable.invoke(Modifier.isStatic(callable.getModifiers()) ? null : receiver, converted);
            if (method.getReturnType() == void.class) {
                return Void.TYPE;
            }
            last = result;
            return result;
        }
        for (Class<?> c = type; c != null && values.isEmpty(); c = c.getSuperclass()) {
            for (Field field : c.getDeclaredFields()) {
                if (field.getName().equals(member) && (receiver != null || Modifier.isStatic(field.getModifiers()))
                        && field.trySetAccessible()) {
                    Object result = field.get(Modifier.isStatic(field.getModifiers()) ? null : receiver);
                    last = result;
                    return result;
                }
            }
        }
        throw RpcException.badRequest("no " + member + " on " + type.getName() + " takes these " + values.size()
                + " argument(s)" + (seen.isEmpty() ? "" : "; candidates: " + String.join(" | ", seen)));
    }

    /**
     * The method itself when it can be made accessible; otherwise, for a public method of a hidden JDK class (the
     * values of a HashMap, List.of), the same method on a public supertype of the receiver's class; otherwise null.
     */
    private static Method accessible(Method method, Class<?> type) {
        if (method.trySetAccessible()) {
            return method;
        }
        if (!Modifier.isPublic(method.getModifiers())) {
            return null;
        }
        List<Class<?>> supertypes = new ArrayList<>();
        for (Class<?> c = type; c != null; c = c.getSuperclass()) {
            supertypes.add(c);
            interfaces(c, supertypes);
        }
        for (Class<?> c : supertypes) {
            if (!Modifier.isPublic(c.getModifiers()) || !c.getModule().isExported(c.getPackageName())) {
                continue;
            }
            try {
                return c.getMethod(method.getName(), method.getParameterTypes());
            } catch (NoSuchMethodException ignored) {
                // not declared there; try the next supertype
            }
        }
        return null;
    }

    private static void interfaces(Class<?> type, List<Class<?>> out) {
        for (Class<?> i : type.getInterfaces()) {
            if (!out.contains(i)) {
                out.add(i);
                interfaces(i, out);
            }
        }
    }

    private static Object[] convert(Class<?>[] types, List<Object> values) {
        Object[] out = new Object[types.length];
        for (int i = 0; i < types.length; i++) {
            Object value = values.get(i);
            Class<?> type = types[i];
            if (value == null) {
                if (type.isPrimitive()) {
                    return null;
                }
                out[i] = null;
            } else if (value instanceof java.math.BigDecimal number) {
                Object n = number(number, type);
                if (n == null) {
                    return null;
                }
                out[i] = n;
            } else if (value instanceof Boolean && (type == boolean.class || type == Boolean.class)) {
                out[i] = value;
            } else if (value instanceof String text && type != String.class && !type.isInstance(text)) {
                Object parsed = parse(text, type);
                if (parsed == null) {
                    return null;
                }
                out[i] = parsed;
            } else if (type.isInstance(value)) {
                out[i] = value;
            } else {
                return null;
            }
        }
        return out;
    }

    private static Object number(java.math.BigDecimal n, Class<?> type) {
        try {
            if (type == int.class || type == Integer.class) {
                return n.intValueExact();
            }
            if (type == long.class || type == Long.class) {
                return n.longValueExact();
            }
            if (type == double.class || type == Double.class) {
                return n.doubleValue();
            }
            if (type == float.class || type == Float.class) {
                return n.floatValue();
            }
            if (type == short.class || type == Short.class) {
                return n.shortValueExact();
            }
            if (type == byte.class || type == Byte.class) {
                return n.byteValueExact();
            }
        } catch (ArithmeticException e) {
            return null;
        }
        // An Object, Number or generic parameter (List.of) takes the number as its natural boxed type.
        Number natural = natural(n);
        return type.isInstance(natural) ? natural : null;
    }

    private static Number natural(java.math.BigDecimal n) {
        if (n.stripTrailingZeros().scale() <= 0) {
            try {
                return n.intValueExact();
            } catch (ArithmeticException e) {
                try {
                    return n.longValueExact();
                } catch (ArithmeticException ignored) {
                    // too large for a long: falls through to double
                }
            }
        }
        return n.doubleValue();
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    private static Object parse(String text, Class<?> type) {
        // A whole number past 2^53 travels as a string, since JSON numbers lose its low digits.
        if (type.isPrimitive() || Number.class.isAssignableFrom(type)) {
            try {
                return number(new java.math.BigDecimal(text.strip()), type);
            } catch (NumberFormatException e) {
                return null;
            }
        }
        if (type.isEnum()) {
            for (Object constant : type.getEnumConstants()) {
                if (((Enum) constant).name().equalsIgnoreCase(text)) {
                    return constant;
                }
            }
            return null;
        }
        if (type == ResourceLocation.class) {
            return ResourceLocation.tryParse(text);
        }
        return null;
    }

    private static JsonElement describe(Object result, HolderLookup.Provider registries) {
        JsonObject out = Json.obj();
        if (result == Void.TYPE) {
            out.addProperty("type", "void");
            return out;
        }
        if (result == null) {
            out.addProperty("type", "null");
            return out;
        }
        out.addProperty("type", result.getClass().getName());
        if (result instanceof Number number && !exactInJson(number)) {
            // Longs past 2^53 and NaN or infinities do not survive a JSON number: they come back as text.
            out.addProperty("value", String.valueOf(number));
            return out;
        }
        if (result instanceof Number || result instanceof Boolean || result instanceof String || result instanceof Character) {
            out.add("value", Json.GSON.toJsonTree(result));
            return out;
        }
        if (result instanceof ItemStack stack) {
            out.add("item", item(stack));
            out.add("data", itemData(stack, registries));
        }
        if (result instanceof Collection<?> collection) {
            out.addProperty("size", collection.size());
            // A list of stacks (an inventory) lists its filled ones with their data.
            if (!collection.isEmpty() && collection.stream().allMatch(ItemStack.class::isInstance)) {
                JsonArray items = new JsonArray();
                int index = 0;
                for (Object element : collection) {
                    ItemStack stack = (ItemStack) element;
                    if (!stack.isEmpty()) {
                        JsonObject entry = Json.obj();
                        entry.addProperty("index", index);
                        entry.add("data", itemData(stack, registries));
                        items.add(entry);
                    }
                    index++;
                }
                out.add("items", items);
                return out;
            }
        }
        String text = result.getClass().isArray() ? arrayText(result) : String.valueOf(result);
        out.addProperty("text", text.length() > MAX_TEXT ? text.substring(0, MAX_TEXT) + "…" : text);
        return out;
    }

    static boolean exactInJson(Number number) {
        if (number instanceof Double || number instanceof Float) {
            return Double.isFinite(number.doubleValue());
        }
        if (number instanceof Integer || number instanceof Short || number instanceof Byte) {
            return true;
        }
        // Longs, big numbers, and Gson's lazily parsed ones: exact when whole and within 2^53, or a finite fraction.
        try {
            java.math.BigDecimal value = new java.math.BigDecimal(number.toString());
            return value.stripTrailingZeros().scale() > 0 || value.abs().compareTo(MAX_EXACT) <= 0;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static String arrayText(Object array) {
        return array instanceof Object[] objects ? Arrays.deepToString(objects) : Arrays.toString(
                java.util.stream.IntStream.range(0, java.lang.reflect.Array.getLength(array))
                        .mapToObj(i -> java.lang.reflect.Array.get(array, i)).toArray());
    }

    private static RpcException failure(Throwable e) {
        StringBuilder text = new StringBuilder(String.valueOf(e));
        StackTraceElement[] trace = e.getStackTrace();
        for (int i = 0; i < Math.min(8, trace.length); i++) {
            text.append("\n  at ").append(trace[i]);
        }
        return new RpcException("invoke_failed", text.toString());
    }

    //endregion
}
