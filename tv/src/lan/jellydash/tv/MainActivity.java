package lan.jellydash.tv;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

/**
 * Shows the jellydash page full screen in a WebView, for the Android TV home screen.
 * The address comes from res/values/config.xml, which build.sh writes from JELLYDASH_TV_URL.
 */
public class MainActivity extends Activity {
	private static final long RETRY_DELAY_MILLISECONDS = 10000;

	private final Handler retryHandler = new Handler(Looper.getMainLooper());
	private TextView errorOverlay;
	private boolean mainFrameFailed;
	private String startUrl;
	private WebView webView;

	private final Runnable retryLoad = new Runnable() {
		@Override
		public void run() {
			webView.loadUrl(startUrl);
		}
	};

	@Override
	protected void onCreate(Bundle savedInstanceState) {
		super.onCreate(savedInstanceState);
		// A dashboard on a TV is there to be watched: keep the screensaver away while it is open.
		getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
		startUrl = getString(R.string.start_url);

		webView = new WebView(this);
		webView.setBackgroundColor(Color.parseColor("#282a36"));
		webView.setFocusable(true);
		webView.setFocusableInTouchMode(true);

		WebSettings settings = webView.getSettings();
		settings.setJavaScriptEnabled(true);
		settings.setDomStorageEnabled(true);
		settings.setDatabaseEnabled(true);
		settings.setMediaPlaybackRequiresUserGesture(false);
		settings.setCacheMode(WebSettings.LOAD_DEFAULT);

		webView.setWebViewClient(new WebViewClient() {
			@Override
			public boolean shouldOverrideUrlLoading(WebView view, String url) {
				// Every link opens inside the app; there is no browser on the TV to hand it to.
				return false;
			}

			@Override
			public void onPageStarted(WebView view, String url, Bitmap favicon) {
				mainFrameFailed = false;
			}

			@Override
			public void onPageFinished(WebView view, String url) {
				if (!mainFrameFailed) {
					errorOverlay.setVisibility(View.GONE);
				}
			}

			// The newer onReceivedError(WebResourceRequest, WebResourceError) forwards main-frame
			// failures here by default, so this one override covers every API level.
			@Override
			@SuppressWarnings("deprecation")
			public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
				mainFrameFailed = true;
				errorOverlay.setText("Cannot reach jellydash\n\n" + failingUrl + "\n" + description
					+ "\n\nRetrying every " + (RETRY_DELAY_MILLISECONDS / 1000) + " seconds. Back exits.");
				errorOverlay.setVisibility(View.VISIBLE);
				retryHandler.removeCallbacks(retryLoad);
				retryHandler.postDelayed(retryLoad, RETRY_DELAY_MILLISECONDS);
			}
		});

		errorOverlay = new TextView(this);
		errorOverlay.setBackgroundColor(Color.parseColor("#282a36"));
		errorOverlay.setGravity(Gravity.CENTER);
		errorOverlay.setTextColor(Color.parseColor("#f8f8f2"));
		errorOverlay.setTextSize(22);
		errorOverlay.setVisibility(View.GONE);

		FrameLayout root = new FrameLayout(this);
		FrameLayout.LayoutParams fill = new FrameLayout.LayoutParams(
			ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
		root.addView(webView, fill);
		root.addView(errorOverlay, fill);
		setContentView(root);

		webView.loadUrl(startUrl);
		webView.requestFocus();
	}

	@Override
	public boolean onKeyDown(int keyCode, KeyEvent event) {
		if (keyCode == KeyEvent.KEYCODE_BACK) {
			if (errorOverlay.getVisibility() != View.VISIBLE && webView.canGoBack()) {
				webView.goBack();
				return true;
			}
			finish();
			return true;
		}
		if (keyCode == KeyEvent.KEYCODE_MENU) {
			retryHandler.removeCallbacks(retryLoad);
			webView.reload();
			return true;
		}
		return super.onKeyDown(keyCode, event);
	}

	@Override
	protected void onResume() {
		super.onResume();
		webView.onResume();
		webView.resumeTimers();
	}

	@Override
	protected void onPause() {
		// Stop polling the NAS while the app is in the background.
		webView.onPause();
		webView.pauseTimers();
		super.onPause();
	}

	@Override
	protected void onDestroy() {
		retryHandler.removeCallbacks(retryLoad);
		webView.destroy();
		super.onDestroy();
	}
}
