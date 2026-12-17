package tv.jellydash;

import android.app.Activity;
import android.graphics.Bitmap;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

/**
 * Shows the jellydash page full screen in a WebView, for the Android TV home screen.
 * The address comes from res/values/config.xml, which build.sh writes from JELLYDASH_TV_URL.
 */
public class MainActivity extends Activity {
	private static final int BACKGROUND_COLOR = Color.parseColor("#282a36");
	private static final long RETRY_DELAY_MILLISECONDS = 10000;

	private final Handler retryHandler = new Handler(Looper.getMainLooper());
	private TextView errorOverlay;
	private View loadingSplash;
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
		webView.setBackgroundColor(BACKGROUND_COLOR);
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
					// The page has its own splash from here until the dashboard has data.
					loadingSplash.setVisibility(View.GONE);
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
		errorOverlay.setBackgroundColor(BACKGROUND_COLOR);
		errorOverlay.setGravity(Gravity.CENTER);
		errorOverlay.setTextColor(Color.parseColor("#f8f8f2"));
		errorOverlay.setTextSize(22);
		errorOverlay.setVisibility(View.GONE);

		FrameLayout root = new FrameLayout(this);
		FrameLayout.LayoutParams fill = new FrameLayout.LayoutParams(
			ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
		loadingSplash = createLoadingSplash();
		root.addView(webView, fill);
		root.addView(loadingSplash, fill);
		root.addView(errorOverlay, fill);
		setContentView(root);

		webView.loadUrl(startUrl);
		webView.requestFocus();
	}

	/** The same brand and sliding bar as the page's splash, so the hand-over to the page is seamless. */
	private View createLoadingSplash() {
		SpannableString brand = new SpannableString("jellydash");
		brand.setSpan(new ForegroundColorSpan(Color.parseColor("#ff79c6")), 0, 5, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
		brand.setSpan(new ForegroundColorSpan(Color.parseColor("#bd93f9")), 5, 9, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
		TextView brandText = new TextView(this);
		brandText.setText(brand);
		brandText.setTextSize(34);
		brandText.setTypeface(Typeface.create(Typeface.MONOSPACE, Typeface.BOLD));

		ProgressBar progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
		progressBar.setIndeterminate(true);
		progressBar.setIndeterminateTintList(ColorStateList.valueOf(Color.parseColor("#bd93f9")));
		float density = getResources().getDisplayMetrics().density;
		LinearLayout.LayoutParams progressSize = new LinearLayout.LayoutParams((int) (240 * density), (int) (4 * density));
		progressSize.topMargin = (int) (18 * density);

		LinearLayout splash = new LinearLayout(this);
		splash.setOrientation(LinearLayout.VERTICAL);
		splash.setGravity(Gravity.CENTER);
		splash.setBackgroundColor(BACKGROUND_COLOR);
		splash.addView(brandText);
		splash.addView(progressBar, progressSize);
		return splash;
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
