package com.gathin.photoglobe;

import android.app.Activity;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.WindowManager;

public class MainActivity extends Activity {
    private Stage stage;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        stage = new Stage(this, false);
        setContentView(stage);
    }

    @Override
    protected void onResume() {
        super.onResume();
        stage.resume();
    }

    @Override
    protected void onPause() {
        stage.pause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        stage.release();
        super.onDestroy();
    }

    @Override
    public boolean onKeyDown(int code, KeyEvent event) {
        return stage.key(code, event.getRepeatCount()) || super.onKeyDown(code, event);
    }

    @Override
    public boolean onKeyUp(int code, KeyEvent event) {
        stage.keyUp();
        return super.onKeyUp(code, event);
    }
}
