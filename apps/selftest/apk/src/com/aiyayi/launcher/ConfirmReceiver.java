package com.aiyayi.launcher;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Receives the confirm notification actions for sms.send / dial (ConfirmGate). */
public class ConfirmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if ("com.aiyayi.yayiselftest.CONFIRM".equals(intent == null ? null : intent.getAction())) {
            ConfirmGate.answer(intent.getBooleanExtra("answer", false));
        }
    }
}
