package com.gathin.photoglobe;

import android.service.dreams.DreamService;

/** The same globe as a screensaver: tours random trips until a button is pressed. */
public class GlobeDream extends DreamService {
    private Stage stage;

    @Override
    public void onAttachedToWindow() {
        super.onAttachedToWindow();
        setInteractive(false);
        setFullscreen(true);
        stage = new Stage(this, true);
        setContentView(stage);
    }

    @Override
    public void onDreamingStarted() {
        super.onDreamingStarted();
        stage.resume();
    }

    @Override
    public void onDreamingStopped() {
        stage.pause();
        super.onDreamingStopped();
    }

    @Override
    public void onDetachedFromWindow() {
        stage.release();
        super.onDetachedFromWindow();
    }
}
