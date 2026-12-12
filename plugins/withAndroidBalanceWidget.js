const fs = require('node:fs');
const path = require('node:path');
const {
  withAndroidManifest,
  withDangerousMod,
  withMainApplication,
  withStringsXml,
} = require('expo/config-plugins');

const PACKAGE_NAME = 'com.personalfinanceos.app';
const WIDGET_SUBPACKAGE = `${PACKAGE_NAME}.widget`;
const PROVIDER_CLASS = `${WIDGET_SUBPACKAGE}.PfosBalanceWidgetProvider`;

const PFOS_WIDGET_STORE_KT = `package ${WIDGET_SUBPACKAGE}

import android.content.Context
import org.json.JSONObject

data class PfosWidgetSnapshot(
  val ledgerName: String,
  val monthLabel: String,
  val balanceText: String,
  val moneyInText: String,
  val moneyOutText: String,
  val budgetBadgeText: String?,
  val budgetOverLimit: Boolean,
  val privacyHidden: Boolean,
  val isEmpty: Boolean
)

/**
 * App-private SharedPreferences store for minimal Home-Screen Widget display data (ADR-0006).
 * Uses MODE_PRIVATE and is excluded from Android Auto Backup via pfos_backup_rules.xml.
 * Never stores SQLCipher keys, database paths, or transaction history.
 */
object PfosWidgetStore {
  private const val PREFS_NAME = "pfos_widget_snapshot_v1"
  private const val KEY_PAYLOAD = "snapshot_json"

  private fun defaultSnapshot(): PfosWidgetSnapshot =
    PfosWidgetSnapshot(
      ledgerName = "Personal",
      monthLabel = "This month",
      balanceText = "Rs 0",
      moneyInText = "Rs 0",
      moneyOutText = "Rs 0",
      budgetBadgeText = null,
      budgetOverLimit = false,
      privacyHidden = false,
      isEmpty = true
    )

  fun saveJson(context: Context, json: String) {
    // Validate JSON structure before persisting
    JSONObject(json)
    val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().putString(KEY_PAYLOAD, json).apply()
  }

  fun clear(context: Context) {
    val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    prefs.edit().clear().apply()
  }

  fun load(context: Context): PfosWidgetSnapshot {
    val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    val raw = prefs.getString(KEY_PAYLOAD, null) ?: return defaultSnapshot()
    return try {
      val obj = JSONObject(raw)
      val budgetText = if (obj.isNull("budgetBadgeText")) null else obj.optString("budgetBadgeText", "").ifBlank { null }
      PfosWidgetSnapshot(
        ledgerName = obj.optString("ledgerName", "Personal").ifBlank { "Personal" },
        monthLabel = obj.optString("monthLabel", "This month").ifBlank { "This month" },
        balanceText = obj.optString("balanceText", "Rs 0").ifBlank { "Rs 0" },
        moneyInText = obj.optString("moneyInText", "Rs 0").ifBlank { "Rs 0" },
        moneyOutText = obj.optString("moneyOutText", "Rs 0").ifBlank { "Rs 0" },
        budgetBadgeText = budgetText,
        budgetOverLimit = obj.optBoolean("budgetOverLimit", false),
        privacyHidden = obj.optBoolean("privacyHidden", false),
        isEmpty = obj.optBoolean("isEmpty", false)
      )
    } catch (_: Exception) {
      defaultSnapshot()
    }
  }
}
`;

const PFOS_WIDGET_PROVIDER_KT = `package ${WIDGET_SUBPACKAGE}

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import ${PACKAGE_NAME}.R

/**
 * AMOLED Home-Screen Widget for Personal Finance OS (ADR-0006).
 * Displays pre-formatted balance, current-month cash flow, optional budget badge,
 * privacy masking, and direct deep-link actions into PFOS.
 */
class PfosBalanceWidgetProvider : AppWidgetProvider() {

  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray
  ) {
    for (appWidgetId in appWidgetIds) {
      updateSingleWidget(context, appWidgetManager, appWidgetId)
    }
  }

  override fun onEnabled(context: Context) {
    super.onEnabled(context)
    updateAllWidgets(context)
  }

  companion object {
    private const val REQ_OPEN_HOME = 4101
    private const val REQ_QUICK_ADD = 4102
    private const val REQ_SCAN_RECEIPT = 4103

    private fun buildDeepLinkPendingIntent(
      context: Context,
      requestCode: Int,
      deepLinkUri: String
    ): PendingIntent {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(deepLinkUri)).apply {
        setPackage(context.packageName)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      }
      return PendingIntent.getActivity(
        context,
        requestCode,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }

    fun updateSingleWidget(
      context: Context,
      appWidgetManager: AppWidgetManager,
      appWidgetId: Int
    ) {
      val snap = PfosWidgetStore.load(context)
      val views = RemoteViews(context.packageName, R.layout.pfos_balance_widget)

      val headerLabel = if (snap.privacyHidden) {
        "\${snap.ledgerName} · Private"
      } else {
        snap.ledgerName
      }
      views.setTextViewText(R.id.widget_ledger_name, headerLabel)
      views.setTextViewText(R.id.widget_balance_value, snap.balanceText)
      views.setTextViewText(R.id.widget_month_in_label, "\${snap.monthLabel} in")
      views.setTextViewText(R.id.widget_month_in_value, snap.moneyInText)
      views.setTextViewText(R.id.widget_month_out_label, "\${snap.monthLabel} out")
      views.setTextViewText(R.id.widget_month_out_value, snap.moneyOutText)

      if (snap.budgetBadgeText != null) {
        views.setViewVisibility(R.id.widget_budget_badge, View.VISIBLE)
        views.setTextViewText(R.id.widget_budget_badge, snap.budgetBadgeText)
        if (snap.budgetOverLimit) {
          views.setInt(R.id.widget_budget_badge, "setBackgroundResource", R.drawable.pfos_widget_budget_danger_pill)
          views.setTextColor(R.id.widget_budget_badge, Color.parseColor("#FF6B6B"))
        } else {
          views.setInt(R.id.widget_budget_badge, "setBackgroundResource", R.drawable.pfos_widget_budget_pill)
          views.setTextColor(R.id.widget_budget_badge, Color.parseColor("#22C98B"))
        }
      } else {
        views.setViewVisibility(R.id.widget_budget_badge, View.GONE)
      }

      val openHomeIntent = buildDeepLinkPendingIntent(context, REQ_OPEN_HOME, "pfos://")
      val quickAddIntent = buildDeepLinkPendingIntent(context, REQ_QUICK_ADD, "pfos://transaction/new")
      val scanReceiptIntent = buildDeepLinkPendingIntent(context, REQ_SCAN_RECEIPT, "pfos://receipt/scan")

      views.setOnClickPendingIntent(R.id.widget_root, openHomeIntent)
      views.setOnClickPendingIntent(R.id.widget_btn_add, quickAddIntent)
      views.setOnClickPendingIntent(R.id.widget_btn_scan, scanReceiptIntent)

      appWidgetManager.updateAppWidget(appWidgetId, views)
    }

    fun updateAllWidgets(context: Context) {
      val appContext = context.applicationContext
      val manager = AppWidgetManager.getInstance(appContext)
      val component = ComponentName(appContext, PfosBalanceWidgetProvider::class.java)
      val widgetIds = manager.getAppWidgetIds(component)
      if (widgetIds.isEmpty()) {
        return
      }
      for (id in widgetIds) {
        updateSingleWidget(appContext, manager, id)
      }
    }
  }
}
`;

const PFOS_WIDGET_MODULE_KT = `package ${WIDGET_SUBPACKAGE}

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Lightweight React Native bridge pushing pre-formatted widget display snapshots
 * into app-private SharedPreferences and triggering immediate AppWidget refresh.
 */
class PfosWidgetModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "PfosWidgetBridge"

  @ReactMethod
  fun updateSnapshot(snapshotJson: String, promise: Promise) {
    try {
      PfosWidgetStore.saveJson(reactContext.applicationContext, snapshotJson)
      PfosBalanceWidgetProvider.updateAllWidgets(reactContext.applicationContext)
      promise.resolve(true)
    } catch (err: Exception) {
      promise.reject("WIDGET_UPDATE_FAILED", err.message ?: "Failed to update widget snapshot", err)
    }
  }

  @ReactMethod
  fun clearSnapshot(promise: Promise) {
    try {
      PfosWidgetStore.clear(reactContext.applicationContext)
      PfosBalanceWidgetProvider.updateAllWidgets(reactContext.applicationContext)
      promise.resolve(true)
    } catch (err: Exception) {
      promise.reject("WIDGET_CLEAR_FAILED", err.message ?: "Failed to clear widget snapshot", err)
    }
  }
}
`;

const PFOS_WIDGET_PACKAGE_KT = `package ${WIDGET_SUBPACKAGE}

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class PfosWidgetPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(PfosWidgetModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
`;

const WIDGET_BG_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#000000" />
    <corners android:radius="22dp" />
    <stroke android:width="1dp" android:color="#1E2421" />
</shape>
`;

const WIDGET_SURFACE_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#101211" />
    <corners android:radius="14dp" />
</shape>
`;

const WIDGET_BTN_PRIMARY_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#22C98B" />
    <corners android:radius="999dp" />
</shape>
`;

const WIDGET_BTN_SECONDARY_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#181C1A" />
    <corners android:radius="999dp" />
    <stroke android:width="1dp" android:color="#252C28" />
</shape>
`;

const WIDGET_BUDGET_PILL_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#112A20" />
    <corners android:radius="999dp" />
</shape>
`;

const WIDGET_BUDGET_DANGER_PILL_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
    <solid android:color="#2B1417" />
    <corners android:radius="999dp" />
</shape>
`;

const WIDGET_DOT_XML = `<?xml version="1.0" encoding="utf-8"?>
<shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="oval">
    <solid android:color="#22C98B" />
    <size android:width="7dp" android:height="7dp" />
</shape>
`;

const WIDGET_LAYOUT_XML = `<?xml version="1.0" encoding="utf-8"?>
<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:id="@+id/widget_root"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:background="@drawable/pfos_widget_bg"
    android:orientation="vertical"
    android:paddingStart="14dp"
    android:paddingTop="12dp"
    android:paddingEnd="14dp"
    android:paddingBottom="12dp">

    <!-- Header Row: Ledger Name + Optional Remaining Monthly Budget Pill -->
    <LinearLayout
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:gravity="center_vertical"
        android:orientation="horizontal">

        <ImageView
            android:layout_width="7dp"
            android:layout_height="7dp"
            android:layout_marginEnd="6dp"
            android:contentDescription="@null"
            android:src="@drawable/pfos_widget_dot" />

        <TextView
            android:id="@+id/widget_ledger_name"
            android:layout_width="0dp"
            android:layout_height="wrap_content"
            android:layout_weight="1"
            android:ellipsize="end"
            android:maxLines="1"
            android:text="Personal"
            android:textColor="#9AA39E"
            android:textSize="12sp"
            android:textStyle="bold" />

        <TextView
            android:id="@+id/widget_budget_badge"
            android:layout_width="wrap_content"
            android:layout_height="wrap_content"
            android:background="@drawable/pfos_widget_budget_pill"
            android:ellipsize="end"
            android:maxLines="1"
            android:paddingStart="8dp"
            android:paddingTop="3dp"
            android:paddingEnd="8dp"
            android:paddingBottom="3dp"
            android:textColor="#22C98B"
            android:textSize="10sp"
            android:textStyle="bold"
            android:visibility="gone" />
    </LinearLayout>

    <!-- Hero Total Balance -->
    <TextView
        android:id="@+id/widget_balance_value"
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:layout_marginTop="4dp"
        android:ellipsize="end"
        android:fontFeatureSettings="tnum"
        android:maxLines="1"
        android:text="Rs 0"
        android:textColor="#F5F7F6"
        android:textSize="24sp"
        android:textStyle="bold" />

    <!-- Monthly Cash Flow Strip -->
    <LinearLayout
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:layout_marginTop="8dp"
        android:background="@drawable/pfos_widget_surface"
        android:gravity="center_vertical"
        android:orientation="horizontal"
        android:paddingStart="10dp"
        android:paddingTop="7dp"
        android:paddingEnd="10dp"
        android:paddingBottom="7dp">

        <LinearLayout
            android:layout_width="0dp"
            android:layout_height="wrap_content"
            android:layout_weight="1"
            android:orientation="vertical">

            <TextView
                android:id="@+id/widget_month_in_label"
                android:layout_width="match_parent"
                android:layout_height="wrap_content"
                android:ellipsize="end"
                android:maxLines="1"
                android:text="Month in"
                android:textColor="#7D8681"
                android:textSize="10sp" />

            <TextView
                android:id="@+id/widget_month_in_value"
                android:layout_width="match_parent"
                android:layout_height="wrap_content"
                android:ellipsize="end"
                android:fontFeatureSettings="tnum"
                android:maxLines="1"
                android:text="Rs 0"
                android:textColor="#22C98B"
                android:textSize="13sp"
                android:textStyle="bold" />
        </LinearLayout>

        <TextView
            android:layout_width="1dp"
            android:layout_height="24dp"
            android:layout_marginStart="8dp"
            android:layout_marginEnd="8dp"
            android:background="#222825"
            android:text="" />

        <LinearLayout
            android:layout_width="0dp"
            android:layout_height="wrap_content"
            android:layout_weight="1"
            android:orientation="vertical">

            <TextView
                android:id="@+id/widget_month_out_label"
                android:layout_width="match_parent"
                android:layout_height="wrap_content"
                android:ellipsize="end"
                android:maxLines="1"
                android:text="Month out"
                android:textColor="#7D8681"
                android:textSize="10sp" />

            <TextView
                android:id="@+id/widget_month_out_value"
                android:layout_width="match_parent"
                android:layout_height="wrap_content"
                android:ellipsize="end"
                android:fontFeatureSettings="tnum"
                android:maxLines="1"
                android:text="Rs 0"
                android:textColor="#F5F7F6"
                android:textSize="13sp"
                android:textStyle="bold" />
        </LinearLayout>
    </LinearLayout>

    <!-- Deep-Link Quick Actions -->
    <LinearLayout
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:layout_marginTop="8dp"
        android:orientation="horizontal">

        <TextView
            android:id="@+id/widget_btn_add"
            android:layout_width="0dp"
            android:layout_height="34dp"
            android:layout_marginEnd="8dp"
            android:layout_weight="1"
            android:background="@drawable/pfos_widget_btn_primary"
            android:gravity="center"
            android:maxLines="1"
            android:text="+ Add"
            android:textColor="#000000"
            android:textSize="12sp"
            android:textStyle="bold" />

        <TextView
            android:id="@+id/widget_btn_scan"
            android:layout_width="0dp"
            android:layout_height="34dp"
            android:layout_weight="1"
            android:background="@drawable/pfos_widget_btn_secondary"
            android:gravity="center"
            android:maxLines="1"
            android:text="Scan receipt"
            android:textColor="#F5F7F6"
            android:textSize="12sp"
            android:textStyle="bold" />
    </LinearLayout>
</LinearLayout>
`;

const WIDGET_INFO_XML = `<?xml version="1.0" encoding="utf-8"?>
<appwidget-provider xmlns:android="http://schemas.android.com/apk/res/android"
    android:description="@string/pfos_widget_description"
    android:initialLayout="@layout/pfos_balance_widget"
    android:minWidth="180dp"
    android:minHeight="110dp"
    android:minResizeWidth="110dp"
    android:minResizeHeight="100dp"
    android:maxResizeWidth="530dp"
    android:maxResizeHeight="400dp"
    android:resizeMode="horizontal|vertical"
    android:targetCellWidth="4"
    android:targetCellHeight="2"
    android:updatePeriodMillis="0"
    android:widgetCategory="home_screen" />
`;

/**
 * Expo Config Plugin generating the zero-dependency Android AMOLED Home-Screen Widget
 * (`AppWidgetProvider` + app-private `SharedPreferences` + React Native `PfosWidgetBridge`).
 */
function withAndroidBalanceWidget(config) {
  config = withStringsXml(config, (modConfig) => {
    const resources = modConfig.modResults.resources;
    resources.string = resources.string || [];
    const exists = resources.string.some((item) => item.$?.name === 'pfos_widget_description');
    if (!exists) {
      resources.string.push({
        $: { name: 'pfos_widget_description' },
        _: 'Encrypted local balance, monthly cash flow, and quick actions',
      });
    }
    return modConfig;
  });

  config = withAndroidManifest(config, (modConfig) => {
    const app = modConfig.modResults.manifest.application?.[0];
    if (!app) {
      return modConfig;
    }

    app.receiver = app.receiver || [];
    const alreadyRegistered = app.receiver.some((r) => r.$?.['android:name'] === PROVIDER_CLASS);
    if (!alreadyRegistered) {
      app.receiver.push({
        $: {
          'android:name': PROVIDER_CLASS,
          'android:label': 'PFOS Balance',
          'android:exported': 'true',
        },
        'intent-filter': [
          {
            action: [
              {
                $: {
                  'android:name': 'android.appwidget.action.APPWIDGET_UPDATE',
                },
              },
            ],
          },
        ],
        'meta-data': [
          {
            $: {
              'android:name': 'android.appwidget.provider',
              'android:resource': '@xml/pfos_balance_widget_info',
            },
          },
        ],
      });
    }
    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    let contents = modConfig.modResults.contents;
    const importLine = `import ${WIDGET_SUBPACKAGE}.PfosWidgetPackage`;
    if (!contents.includes(importLine)) {
      contents = contents.replace(
        `package ${PACKAGE_NAME}`,
        `package ${PACKAGE_NAME}\n${importLine}`,
      );
    }
    if (!contents.includes('add(PfosWidgetPackage())')) {
      contents = contents.replace(
        'PackageList(this).packages.apply {',
        'PackageList(this).packages.apply {\n          add(PfosWidgetPackage())',
      );
    }
    modConfig.modResults.contents = contents;
    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const mainRoot = path.join(modConfig.modRequest.platformProjectRoot, 'app', 'src', 'main');
      const widgetSrcDir = path.join(mainRoot, 'java', 'com', 'personalfinanceos', 'app', 'widget');
      const layoutDir = path.join(mainRoot, 'res', 'layout');
      const drawableDir = path.join(mainRoot, 'res', 'drawable');
      const xmlDir = path.join(mainRoot, 'res', 'xml');

      for (const dir of [widgetSrcDir, layoutDir, drawableDir, xmlDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      fs.writeFileSync(path.join(widgetSrcDir, 'PfosWidgetStore.kt'), PFOS_WIDGET_STORE_KT, 'utf8');
      fs.writeFileSync(
        path.join(widgetSrcDir, 'PfosBalanceWidgetProvider.kt'),
        PFOS_WIDGET_PROVIDER_KT,
        'utf8',
      );
      fs.writeFileSync(
        path.join(widgetSrcDir, 'PfosWidgetModule.kt'),
        PFOS_WIDGET_MODULE_KT,
        'utf8',
      );
      fs.writeFileSync(
        path.join(widgetSrcDir, 'PfosWidgetPackage.kt'),
        PFOS_WIDGET_PACKAGE_KT,
        'utf8',
      );

      fs.writeFileSync(path.join(layoutDir, 'pfos_balance_widget.xml'), WIDGET_LAYOUT_XML, 'utf8');
      fs.writeFileSync(path.join(drawableDir, 'pfos_widget_bg.xml'), WIDGET_BG_XML, 'utf8');
      fs.writeFileSync(
        path.join(drawableDir, 'pfos_widget_surface.xml'),
        WIDGET_SURFACE_XML,
        'utf8',
      );
      fs.writeFileSync(
        path.join(drawableDir, 'pfos_widget_btn_primary.xml'),
        WIDGET_BTN_PRIMARY_XML,
        'utf8',
      );
      fs.writeFileSync(
        path.join(drawableDir, 'pfos_widget_btn_secondary.xml'),
        WIDGET_BTN_SECONDARY_XML,
        'utf8',
      );
      fs.writeFileSync(
        path.join(drawableDir, 'pfos_widget_budget_pill.xml'),
        WIDGET_BUDGET_PILL_XML,
        'utf8',
      );
      fs.writeFileSync(
        path.join(drawableDir, 'pfos_widget_budget_danger_pill.xml'),
        WIDGET_BUDGET_DANGER_PILL_XML,
        'utf8',
      );
      fs.writeFileSync(path.join(drawableDir, 'pfos_widget_dot.xml'), WIDGET_DOT_XML, 'utf8');
      fs.writeFileSync(path.join(xmlDir, 'pfos_balance_widget_info.xml'), WIDGET_INFO_XML, 'utf8');

      return modConfig;
    },
  ]);

  return config;
}

module.exports = withAndroidBalanceWidget;
module.exports.WIDGET_LAYOUT_XML = WIDGET_LAYOUT_XML;
module.exports.WIDGET_INFO_XML = WIDGET_INFO_XML;
