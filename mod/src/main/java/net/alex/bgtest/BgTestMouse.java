package net.alex.bgtest;

/**
 * Mouse input the way GLFW would deliver it, added to {@code MouseHandler} by its mixin: the cursor position and the
 * button path run exactly as a real click does, NeoForge's screen events included.
 */
public interface BgTestMouse {
    /** Moves the cursor to window pixels, as the cursor callback does (drags a held button). */
    void bgtest$moveTo(double x, double y);

    /** Presses ({@code GLFW_PRESS}) or releases ({@code GLFW_RELEASE}) a mouse button at the cursor. */
    void bgtest$button(int button, int action);
}
