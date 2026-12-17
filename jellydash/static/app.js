'use strict';

const COLORS = {
	bg: '#282a36', bgDeep: '#21222c', current: '#44475a', fg: '#f8f8f2', comment: '#6272a4',
	cyan: '#8be9fd', green: '#50fa7b', orange: '#ffb86c', pink: '#ff79c6', purple: '#bd93f9',
	red: '#ff5555', yellow: '#f1fa8c'
};

const state = { data: null, lastSuccess: 0, failures: 0, intervalMs: 2000, inflight: false, timer: null, clockOffset: 0 };

/* Server time in seconds, using the offset measured at the last poll, so durations survive clock skew. */
function serverNow() {
	return Date.now() / 1000 + state.clockOffset;
}

const byId = (id) => document.getElementById(id);

/* ---------- formatting ---------- */

function esc(value) {
	return String(value ?? '').replace(/[&<>"']/g, (character) => ({
		'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
	})[character]);
}

/* Dotted quad with an optional /prefix or :port; IPv6 entries and bracketed endpoints fail this. */
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?(:\d{1,5})?$/;

function isIpv4(address) {
	return typeof address === 'string' && IPV4_PATTERN.test(address);
}

function ipv4Only(addresses) {
	return (addresses || []).filter(isIpv4);
}

function fmtBytes(bytes, decimals = 1) {
	if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '--';
	const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
	let value = Math.max(bytes, 0);
	let index = 0;
	while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
	return `${value.toFixed(index === 0 ? 0 : decimals)} ${units[index]}`;
}

function fmtRate(bytesPerSecond) {
	if (bytesPerSecond === null || bytesPerSecond === undefined) return '--';
	return `${fmtBytes(bytesPerSecond)}/s`;
}

function fmtDuration(seconds) {
	if (seconds === null || seconds === undefined) return '--';
	const total = Math.floor(seconds);
	const days = Math.floor(total / 86400);
	const hours = Math.floor((total % 86400) / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const secs = total % 60;
	const pad = (number) => String(number).padStart(2, '0');
	if (days > 0) return `${days}d ${pad(hours)}:${pad(minutes)}`;
	return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
}

function fmtPct(value, decimals = 0) {
	if (value === null || value === undefined) return '--';
	return `${Number(value).toFixed(decimals)}%`;
}

function fmtNumber(value, decimals = 2, suffix = '') {
	if (value === null || value === undefined) return '--';
	return `${Number(value).toFixed(decimals)}${suffix}`;
}

function levelClass(percent, warn = 70, bad = 90) {
	if (percent === null || percent === undefined) return 'c-comment';
	if (percent >= bad) return 'c-red';
	if (percent >= warn) return 'c-yellow';
	return 'c-green';
}

function barHtml(percent, variant = '') {
	const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
	return `<span class="bar ${variant}"><i style="clip-path: inset(0 ${100 - clamped}% 0 0)"></i></span>`;
}

/* A taller bar with text at each end: the filled amount on the left, the remainder on the right. */
function labeledBarHtml(percent, leftText, rightText, variant = '') {
	const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
	return `<span class="bar labeled ${variant}"><i style="clip-path: inset(0 ${100 - clamped}% 0 0)"></i>` +
		`<span class="l">${esc(leftText)}</span><span class="r">${esc(rightText)}</span></span>`;
}

function kvHtml(rows) {
	return rows.filter((row) => row).map(([key, value, extraClass]) =>
		`<span class="k ${extraClass || ''}">${esc(key)}</span><span class="v ${extraClass || ''}">${value}</span>`
	).join('');
}

function tag(text, variant = '') {
	return `<span class="tag ${variant}">${esc(text)}</span>`;
}

function statusDot(variant) {
	const symbol = { ok: '●', bad: '●', warn: '●', dim: '○' }[variant] || '○';
	const color = { ok: 'c-green', bad: 'c-red', warn: 'c-yellow', dim: 'c-comment' }[variant] || 'c-comment';
	return `<span class="dot ${color}">${symbol}</span>`;
}

/* ---------- graphs ---------- */

class Graph {
	constructor(canvasId, labelId, options) {
		this.canvas = byId(canvasId);
		this.label = byId(labelId);
		this.context = this.canvas.getContext('2d');
		this.series = options.series;
		this.fixedMax = options.max ?? null;
		this.format = options.format || ((value) => fmtPct(value));
		this.points = options.points || 180;
		this.last = null;
		this.hoverIndex = null;
		this.canvas.addEventListener('mousemove', (event) => this.onHover(event));
		this.canvas.addEventListener('mouseleave', () => { this.hoverIndex = null; this.redraw(); });
		if (window.ResizeObserver) {
			new ResizeObserver(() => this.redraw()).observe(this.canvas.parentElement);
		}
	}

	onHover(event) {
		if (!this.last) return;
		const rect = this.canvas.getBoundingClientRect();
		const step = rect.width / Math.max(this.points - 1, 1);
		const length = this.last.length;
		const index = Math.round((rect.width - (event.clientX - rect.left)) / step);
		this.hoverIndex = Math.max(0, Math.min(length - 1, length - 1 - index));
		this.redraw();
	}

	update(histories, intervalSeconds) {
		this.histories = histories;
		this.last = histories[0] || [];
		this.intervalSeconds = intervalSeconds || 2;
		this.redraw();
	}

	redraw() {
		if (!this.histories) return;
		const canvas = this.canvas;
		const ratio = window.devicePixelRatio || 1;
		const width = canvas.clientWidth;
		const height = canvas.clientHeight;
		if (width === 0 || height === 0) return;
		if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
			canvas.width = Math.round(width * ratio);
			canvas.height = Math.round(height * ratio);
		}
		const context = this.context;
		context.setTransform(ratio, 0, 0, ratio, 0, 0);
		context.clearRect(0, 0, width, height);

		let max = this.fixedMax;
		if (max === null) {
			max = 0;
			for (const history of this.histories) for (const value of history) if (value !== null && value > max) max = value;
			max = max > 0 ? max * 1.15 : 1;
		}

		context.strokeStyle = 'rgba(98, 114, 164, 0.25)';
		context.lineWidth = 1;
		for (const fraction of [0.25, 0.5, 0.75]) {
			const y = Math.round(height - fraction * height) + 0.5;
			context.beginPath(); context.moveTo(0, y); context.lineTo(width, y); context.stroke();
		}

		const step = width / Math.max(this.points - 1, 1);
		const top = 18;
		const usable = height - top - 2;
		const xFor = (index, length) => width - (length - 1 - index) * step;
		const yFor = (value) => height - 2 - Math.max(0, Math.min(1, value / max)) * usable;

		this.histories.forEach((history, seriesIndex) => {
			const color = this.series[seriesIndex].color;
			const length = history.length;
			if (length === 0) return;
			const gradient = context.createLinearGradient(0, top, 0, height);
			gradient.addColorStop(0, hexToRgba(color, 0.55));
			gradient.addColorStop(1, hexToRgba(color, 0.03));
			let segmentStart = null;
			const flush = (end) => {
				if (segmentStart === null) return;
				context.beginPath();
				for (let index = segmentStart; index <= end; index += 1) {
					const x = xFor(index, length);
					const y = yFor(history[index]);
					if (index === segmentStart) context.moveTo(x, y); else context.lineTo(x, y);
				}
				context.lineTo(xFor(end, length), height);
				context.lineTo(xFor(segmentStart, length), height);
				context.closePath();
				context.fillStyle = gradient;
				context.fill();
				context.beginPath();
				for (let index = segmentStart; index <= end; index += 1) {
					const x = xFor(index, length);
					const y = yFor(history[index]);
					if (index === segmentStart) context.moveTo(x, y); else context.lineTo(x, y);
				}
				context.strokeStyle = color;
				context.lineWidth = 1.5;
				context.lineJoin = 'round';
				context.stroke();
				segmentStart = null;
			};
			for (let index = 0; index < length; index += 1) {
				if (history[index] === null || history[index] === undefined) { flush(index - 1); continue; }
				if (segmentStart === null) segmentStart = index;
			}
			flush(length - 1);
		});

		const hover = this.hoverIndex;
		const length = this.last.length;
		if (hover !== null && length > 0) {
			const x = Math.round(xFor(hover, length)) + 0.5;
			context.strokeStyle = COLORS.fg;
			context.lineWidth = 1;
			context.setLineDash([3, 3]);
			context.beginPath(); context.moveTo(x, top); context.lineTo(x, height); context.stroke();
			context.setLineDash([]);
			this.histories.forEach((history, seriesIndex) => {
				const value = history[hover];
				if (value === null || value === undefined) return;
				context.fillStyle = this.series[seriesIndex].color;
				context.beginPath(); context.arc(xFor(hover, length), yFor(value), 3, 0, Math.PI * 2); context.fill();
			});
		}
		this.renderLabel(hover);
	}

	renderLabel(hoverIndex) {
		const parts = this.series.map((series, index) => {
			const history = this.histories[index] || [];
			const sample = hoverIndex === null ? history[history.length - 1] : history[hoverIndex];
			return `<span style="color:${series.color}">${esc(series.label)} <b style="color:${COLORS.fg}">${esc(this.format(sample ?? null))}</b></span>`;
		});
		if (hoverIndex !== null) {
			const secondsAgo = (this.last.length - 1 - hoverIndex) * this.intervalSeconds;
			parts.push(`<span class="muted">${secondsAgo === 0 ? 'now' : `-${fmtDuration(secondsAgo)}`}</span>`);
		} else {
			const span = Math.max(this.last.length - 1, 0) * this.intervalSeconds;
			parts.push(`<span class="muted">${span > 0 ? `last ${fmtDuration(span)}` : ''}</span>`);
		}
		this.label.innerHTML = parts.join('');
	}
}

function hexToRgba(hex, alpha) {
	const value = parseInt(hex.slice(1), 16);
	return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

const graphs = {};

function initGraphs(points) {
	graphs.cpu = new Graph('cpu-graph', 'cpu-graph-label', { series: [{ label: 'cpu', color: COLORS.purple }], max: 100, points });
	graphs.mem = new Graph('mem-graph', 'mem-graph-label', { series: [{ label: 'used', color: COLORS.green }], max: 100, points });
	graphs.net = new Graph('net-graph', 'net-graph-label', {
		series: [{ label: '▼ rx', color: COLORS.cyan }, { label: '▲ tx', color: COLORS.pink }],
		format: fmtRate, points
	});
	graphs.disk = new Graph('disk-graph', 'disk-graph-label', {
		series: [{ label: 'read', color: COLORS.purple }, { label: 'write', color: COLORS.green }],
		format: fmtRate, points
	});
	graphs.power = new Graph('power-graph', 'power-graph-label', { series: [{ label: 'battery', color: COLORS.orange }], max: 100, points });
}

/* ---------- renderers ---------- */

function renderHeader(data) {
	const host = data.host || {};
	byId('hostline').innerHTML = [
		`<b>${esc(host.hostname || '?')}</b>`,
		host.model ? esc(host.model) : null,
		host.os ? esc(host.os) : null,
		host.kernel ? `<em>${esc(host.kernel)}</em>` : null,
		host.uptime_s !== undefined ? `up <b>${fmtDuration(host.uptime_s)}</b>` : null
	].filter(Boolean).join(' <span class="c-current">·</span> ');
}

function renderCpu(data) {
	const cpu = data.cpu || {};
	const temp = cpu.temp_c;
	byId('cpu-right').innerHTML = `<span class="${levelClass(cpu.total, 70, 90)}">${fmtPct(cpu.total)}</span>` +
		(temp !== null && temp !== undefined ? ` <span class="c-comment">│</span> <span class="${levelClass(temp, 65, 80)}">${temp.toFixed(0)}°C</span>` : '');
	graphs.cpu.update([data.history.cpu], data.meta.interval);
	byId('cpu-cores').innerHTML = (cpu.cores || []).map((value, index) =>
		`<div class="core"><span class="label">C${index}</span>${barHtml(value)}<span class="pct ${levelClass(value, 70, 90)}">${fmtPct(value)}</span></div>`
	).join('');
	const freq = cpu.freq_mhz ? `${cpu.freq_mhz} MHz${cpu.freq_max_mhz ? ` <span class="c-comment">/ ${cpu.freq_max_mhz}</span>` : ''}` : '--';
	byId('cpu-kv').innerHTML = kvHtml([
		['freq', freq, 'wide-only'],
		['temp', temp !== null && temp !== undefined ? `<span class="${levelClass(temp, 65, 80)}">${temp.toFixed(1)} °C</span>` : '--'],
		cpu.fan_rpm !== null && cpu.fan_rpm !== undefined ? ['fan', `${Math.round(cpu.fan_rpm)} rpm`] : null
	]);
}

/* Engine names as the drivers report them, in the words the dashboard uses. */
const GPU_ENGINE_LABELS = { render: 'render', video: 'video', 'video-enhance': 'enhance', copy: 'copy', compute: 'compute' };

function gpuEngineText(engines) {
	return Object.entries(engines || {}).filter(([, percent]) => percent >= 0.5)
		.sort((first, second) => second[1] - first[1])
		.map(([engine, percent]) => `${GPU_ENGINE_LABELS[engine] || engine} ${fmtPct(percent)}`).join(' · ');
}

/* The integrated GPU sits at the bottom of the cpu box: busiest engine, each engine, and who is using it. */
function renderGpu(data) {
	const gpu = data.gpu || {};
	const container = byId('cpu-gpu');
	container.hidden = !gpu.available;
	if (!gpu.available) return;
	const users = (gpu.clients || []).map((client) => `${esc(client.name)} ${fmtPct(client.percent)}`).join(' · ');
	const detail = [gpuEngineText(gpu.engines), gpu.freq_mhz ? `${gpu.freq_mhz} MHz` : null].filter(Boolean).join(' · ') || 'idle';
	container.innerHTML = `<div class="arc-head"><span class="c-comment">gpu</span><span class="right">${esc(detail)}</span></div>
		<div class="meters"><div class="meter" title="share of time the busiest engine was working (${esc(gpu.driver)})"><span class="label">busy</span>${barHtml(gpu.busy_percent, 'cyan')}<span class="value">${users || '<span class="c-comment">no client active</span>'}</span><span class="pct ${levelClass(gpu.busy_percent, 70, 90)}">${fmtPct(gpu.busy_percent)}</span></div></div>`;
}

function meterHtml(label, value, total, variant) {
	const percent = total ? (value / total) * 100 : 0;
	return `<div class="meter"><span class="label">${esc(label)}</span>${barHtml(percent, variant)}<span class="value">${fmtBytes(value)}</span><span class="pct">${fmtPct(percent)}</span></div>`;
}

function renderMem(data) {
	const mem = data.mem || {};
	byId('mem-right').innerHTML = `<span class="${levelClass(mem.percent, 75, 90)}">${fmtPct(mem.percent)}</span> <span class="c-comment">of ${fmtBytes(mem.total, 1)}</span>`;
	graphs.mem.update([data.history.mem], data.meta.interval);
	byId('mem-meters').innerHTML = [
		meterHtml('used', mem.used, mem.total, 'green'),
		meterHtml('cached', mem.cached, mem.total, 'cyan'),
		mem.arc ? meterHtml('arc', mem.arc, mem.total, 'pink') : '',
		meterHtml('free', mem.free, mem.total, 'purple'),
		mem.swap_total ? meterHtml('swap', mem.swap_used, mem.swap_total, 'orange') : ''
	].join('');
	byId('mem-kv').innerHTML = kvHtml([
		['available', fmtBytes(mem.available)],
		['buffers', fmtBytes(mem.buffers)],
		['swap', mem.swap_total ? `${fmtBytes(mem.swap_used)} / ${fmtBytes(mem.swap_total)}` : 'none']
	]);
}

function renderPower(data) {
	const power = data.power || {};
	byId('box-power').hidden = power.present === false;
	if (power.present === false) return;
	const ups = power.ups || {};
	const source = power.source || 'unknown';
	const sourceText = { battery: 'ON BATTERY', external: 'EXTERNAL POWER', unknown: 'POWER SOURCE UNKNOWN' }[source];
	const sourceVariant = { battery: 'bad', external: 'ok', unknown: 'warn' }[source];
	const sourceNote = ups.available ? `${esc(ups.chip || 'ups')} via NUT` : esc(ups.detail || 'no UPS detected');
	byId('power-source').className = `source-line ${source}`;
	byId('power-source').innerHTML = `${statusDot(sourceVariant)} ${sourceText}<small>${sourceNote}</small>`;

	const rightParts = [];
	if (ups.available && ups.power !== null && ups.power !== undefined) rightParts.push(`${fmtNumber(ups.power, 0, ' W')}`);
	if (ups.available && ups.percent !== null && ups.percent !== undefined) rightParts.push(`🔋 ${fmtPct(ups.percent)}`);
	if (ups.available && ups.on_battery && ups.time_to_empty_s) rightParts.push(`${fmtDuration(ups.time_to_empty_s)} left`);
	byId('power-right').textContent = rightParts.join(' │ ') || '--';

	if (ups.available) {
		const percent = ups.percent;
		const statusText = String(ups.status || 'unknown');
		let statusVariant = 'dim';
		if (ups.on_battery === true) statusVariant = 'bad';
		else if (statusText.startsWith('charging')) statusVariant = 'info';
		else if (statusText === 'full' || statusText === 'online') statusVariant = 'ok';
		const meters = [`<div class="meter"><span class="label">battery</span>${barHtml(percent, 'reverse')}<span class="pct ${levelClass(100 - (percent ?? 0), 50, 80)}">${fmtPct(percent)}</span></div>`];
		if (ups.load_pct !== null && ups.load_pct !== undefined) {
			meters.push(`<div class="meter"><span class="label">load</span>${barHtml(ups.load_pct)}<span class="pct ${levelClass(ups.load_pct, 60, 85)}">${fmtPct(ups.load_pct)}</span></div>`);
		}
		const has = (value) => value !== null && value !== undefined;
		const rows = [
			has(ups.time_to_empty_s) ? ['runtime', `<span class="${ups.on_battery ? 'c-orange' : ''}">${fmtDuration(ups.time_to_empty_s)}</span>${ups.runtime_low_s ? ` <span class="c-comment">(shutdown below ${fmtDuration(ups.runtime_low_s)})</span>` : ''}`] : null,
			ups.time_to_full_s ? ['to full', fmtDuration(ups.time_to_full_s), 'wide-only'] : null,
			has(ups.power) ? ['draw', `${fmtNumber(ups.power, 0, ' W')}${ups.nominal_power_w ? ` <span class="c-comment">of ${fmtNumber(ups.nominal_power_w, 0, ' W')}</span>` : ''}`] : null,
			has(ups.input_voltage) ? ['mains in', `<span class="${ups.on_battery ? 'c-red' : 'c-green'}">${fmtNumber(ups.input_voltage, 1, ' V')}</span>${ups.transfer_low && ups.transfer_high ? ` <span class="c-comment">(ok ${ups.transfer_low}-${ups.transfer_high} V)</span>` : ''}`, 'wide-only'] : null,
			has(ups.output_voltage) ? ['output', fmtNumber(ups.output_voltage, 1, ' V'), 'wide-only'] : null,
			has(ups.voltage) ? ['battery', `${fmtNumber(ups.voltage, 2, ' V')}${ups.voltage_nominal ? ` <span class="c-comment">/ ${fmtNumber(ups.voltage_nominal, 0, ' V')} nominal</span>` : ''}${has(ups.current) ? ` · ${ups.current >= 0 ? '+' : ''}${fmtNumber(ups.current, 2, ' A')}` : ''}`, 'wide-only'] : null,
			ups.test_result ? ['self-test', esc(ups.test_result), 'wide-only'] : null,
			ups.beeper ? ['beeper', esc(ups.beeper), 'wide-only'] : null
		];
		const warnings = (ups.warnings || []).map((warning) => tag(warning, 'bad')).join(' ');
		byId('power-battery').innerHTML = `
			<div class="meters">${meters.join('')}</div>
			<div style="margin-top:6px;font-size:12px">${tag(statusText, statusVariant)} ${warnings}<span class="c-comment"> ${esc(ups.status_text || '')}${ups.detail ? ` · ${esc(ups.detail)}` : ''}</span></div>
			<div class="kv" style="margin-top:6px">${kvHtml(rows)}</div>`;
		byId('power-graph-wrap').classList.remove('hidden');
		graphs.power.update([data.history.battery], data.meta.interval);
	} else {
		byId('power-battery').innerHTML = '';
		byId('power-graph-wrap').classList.add('hidden');
	}
}

function kindTag(kind) {
	const variant = { wifi: 'info', ethernet: 'ok', wireguard: 'dim', bridge: 'dim', virtual: 'dim' }[kind] || 'dim';
	return tag(kind, variant);
}

function renderNetwork(data) {
	const network = data.network || {};
	const interfaces = network.interfaces || [];
	const primary = interfaces.find((entry) => entry.name === network.primary) || interfaces[0];
	if (!primary) {
		byId('net-right').textContent = 'no interfaces';
		byId('net-primary').innerHTML = '';
		byId('net-list').innerHTML = '';
		return;
	}
	byId('net-right').innerHTML = `<span class="c-cyan">▼ ${fmtRate(primary.rx_rate)}</span> <span class="c-pink">▲ ${fmtRate(primary.tx_rate)}</span>`;
	graphs.net.update([data.history.net_rx, data.history.net_tx], data.meta.interval);

	let headline = `<div class="row"><span>${statusDot(primary.up ? 'ok' : 'bad')}</span><div class="main"><span class="name">${esc(primary.name)}</span>${kindTag(primary.kind)}`;
	if (primary.kind === 'wifi' && primary.wifi) {
		const wifi = primary.wifi;
		headline += wifi.ssid ? `<span>“${esc(wifi.ssid)}”</span>` : '';
		headline += wifi.freq_mhz ? `<span class="meta">${wifi.freq_mhz >= 5900 ? '6 GHz' : (wifi.freq_mhz >= 4900 ? '5 GHz' : '2.4 GHz')}</span>` : '';
		headline += `</div>`;
		headline += `<div class="usage"><span class="c-comment">signal</span>${barHtml(wifi.quality_pct, 'reverse')}<span class="pct ${levelClass(100 - (wifi.quality_pct ?? 0), 50, 70)}">${wifi.signal_dbm !== null && wifi.signal_dbm !== undefined ? `${wifi.signal_dbm} dBm` : '--'}</span></div>`;
		const bitrates = [wifi.rx_bitrate_mbps ? `rx ${wifi.rx_bitrate_mbps} Mb/s` : null, wifi.tx_bitrate_mbps ? `tx ${wifi.tx_bitrate_mbps} Mb/s` : null].filter(Boolean).join(' · ');
		headline += `<div class="sub">${fmtPct(wifi.quality_pct)} quality${bitrates ? ' · ' + bitrates : ''}</div>`;
	} else {
		headline += primary.speed_mbps ? `<span class="meta">${primary.speed_mbps >= 1000 ? `${primary.speed_mbps / 1000} Gb/s` : `${primary.speed_mbps} Mb/s`} link</span>` : '';
		headline += `</div>`;
	}
	headline += `<div class="sub">${esc(ipv4Only(primary.ips).join('  ') || 'no address')}</div></div>`;
	byId('net-primary').innerHTML = headline;

	byId('net-list').innerHTML = interfaces.filter((entry) => entry.name !== primary.name).map((entry) => `
		<div class="row">
			<span>${statusDot(entry.up ? 'ok' : 'dim')}</span>
			<div class="main"><span class="name">${esc(entry.name)}</span><span class="wide-only">${kindTag(entry.kind)}</span>
				<span class="right"><span class="c-cyan">▼ ${fmtRate(entry.rx_rate)}</span> <span class="c-pink">▲ ${fmtRate(entry.tx_rate)}</span></span></div>
			<div class="sub live">${esc(ipv4Only(entry.ips).join('  ') || (entry.up ? 'no address' : 'down'))}${entry.kind === 'wifi' && entry.wifi && entry.wifi.signal_dbm !== null ? ` · ${entry.wifi.signal_dbm} dBm` : ''}</div>
		</div>`).join('');
}

/* Router sensors live at the bottom of the net box. Bars fill toward each sensor's critical
   temperature (100 °C when the router does not report one). */
function renderRouter(data) {
	const router = data.router || {};
	const container = byId('net-router');
	container.hidden = !router.enabled;
	if (!router.enabled) return;
	const heading = (right) => `<div class="router-head"><span class="c-comment">router</span><span class="right">${right}</span></div>`;
	if (!router.available) {
		container.innerHTML = heading('<span class="c-red">unreachable</span>') +
			`<div class="health">${esc(router.error || 'no answer from the router')}</div>`;
		return;
	}
	const sensors = router.sensors || [];
	const hottest = sensors.reduce((highest, sensor) => Math.max(highest, sensor.temp_c), -Infinity);
	const fan = router.fan_pct;
	const hasFan = fan !== null && fan !== undefined;
	const summary = [
		sensors.length ? `max ${hottest.toFixed(0)} °C` : null,
		hasFan ? `fan ${fmtPct(fan)}` : null,
		router.latency_ms !== null && router.latency_ms !== undefined ? `${router.latency_ms} ms` : null
	].filter(Boolean).join(' · ');
	const sensorRows = sensors.map((sensor) => {
		const percent = (sensor.temp_c / (sensor.crit_c || 100)) * 100;
		const limit = sensor.crit_c ? `<span class="limit">/ ${sensor.crit_c.toFixed(0)}</span>` : '<span class="limit"></span>';
		return `<div class="meter" title="${esc(sensor.name)}: ${sensor.crit_c ? `critical at ${sensor.crit_c} °C` : 'no critical temperature reported'}"><span class="label">${esc(sensor.label || sensor.name)}</span>${barHtml(percent)}<span class="value ${levelClass(percent, 70, 85)}">${sensor.temp_c.toFixed(1)} °C</span>${limit}</div>`;
	}).join('');
	const fanRow = hasFan ? `<div class="meter"><span class="label">fan</span>${barHtml(fan, 'cyan')}<span class="value">${fmtPct(fan)}</span><span class="limit"></span></div>` : '';
	container.innerHTML = heading(esc(summary)) + `<div class="meters">${sensorRows}${fanRow}</div>`;
}

function fmtAgoSeconds(epochSeconds) {
	if (epochSeconds === null || epochSeconds === undefined) return '';
	const seconds = Math.max(0, serverNow() - epochSeconds);
	if (seconds < 90) return 'just now';
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
	return `${Math.round(seconds / 86400)}d ago`;
}

const ALERT_VARIANTS = { INFO: 'info', NOTICE: 'info', WARNING: 'warn' };

/* TrueNAS version, overall health at a glance and the alerts the TrueNAS UI shows under its bell. */
function renderNas(data) {
	const nas = data.truenas || {};
	if (!nas.available) {
		byId('nas-right').innerHTML = '<span class="c-red">api unavailable</span>';
		byId('nas-status').className = 'source-line unknown';
		byId('nas-status').innerHTML = `${statusDot('warn')} NO API DATA`;
		byId('nas-kv').innerHTML = kvHtml([
			['error', `<span class="c-red">${esc(nas.error || 'waiting for the first answer')}</span>`],
			['url', esc(nas.url || '--')]
		]);
		byId('nas-alerts').innerHTML = '';
		return;
	}
	const pools = nas.pools || [];
	const alerts = nas.alerts || [];
	const unhealthy = pools.filter((pool) => !pool.healthy);
	const serious = alerts.filter((alert) => !ALERT_VARIANTS[alert.level]);
	const variant = unhealthy.length || serious.length ? 'bad' : (alerts.some((alert) => alert.level === 'WARNING') ? 'warn' : 'ok');
	const headline = unhealthy.length ? `POOL ${unhealthy.map((pool) => pool.name).join(', ')} ${unhealthy[0].status || 'UNHEALTHY'}`
		: (serious.length ? `${serious.length} ALERT${serious.length === 1 ? '' : 'S'}` : (variant === 'warn' ? 'WARNINGS' : 'HEALTHY'));
	byId('nas-right').innerHTML = `<span class="c-comment">${esc(nas.version || '')}</span>`;
	byId('nas-status').className = `source-line ${{ ok: 'external', warn: 'unknown', bad: 'battery' }[variant]}`;
	byId('nas-status').innerHTML = `${statusDot(variant)} ${esc(headline)}<small>${pools.length} pool${pools.length === 1 ? '' : 's'} · ${alerts.length} alert${alerts.length === 1 ? '' : 's'}</small>`;
	const scrubs = pools.filter((pool) => pool.scan && pool.scan.state === 'SCANNING')
		.map((pool) => `${esc(pool.name)} ${esc(String(pool.scan.function || 'scan').toLowerCase())} ${fmtPct(pool.scan.percentage, 1)}`);
	byId('nas-kv').innerHTML = kvHtml([
		['version', esc(nas.version || '--')],
		nas.product ? ['hardware', esc(nas.product)] : null,
		scrubs.length ? ['running', scrubs.join(' · ')] : null,
		(nas.problems || []).length ? ['api', `<span class="c-yellow">${esc(nas.problems.join('; '))}</span>`] : null
	]);
	byId('nas-alerts').innerHTML = alerts.map((alert) => {
		const alertVariant = ALERT_VARIANTS[alert.level] || 'bad';
		return `<div class="row">
			<span>${statusDot(alertVariant === 'info' ? 'dim' : alertVariant)}</span>
			<div class="main">${tag(alert.level.toLowerCase(), alertVariant)}<span class="right meta">${esc(fmtAgoSeconds(alert.at))}</span></div>
			<div class="sub"><b>${esc(alert.text)}</b></div>
		</div>`;
	}).join('') || '<div class="c-comment">no alerts</div>';
}

function fmtHandshake(epochSeconds) {
	if (!epochSeconds) return 'never';
	return `${fmtDuration(Math.max(0, serverNow() - epochSeconds))} ago`;
}

/* WireGuard on the router: its interfaces and peers, plus how the person viewing reached the page. */
function renderWireguard(data) {
	const router = data.router || {};
	const wireguard = router.wireguard || {};
	const viewer = data.viewer || {};
	byId('box-wireguard').hidden = !router.enabled;
	byId('wg-viewer').innerHTML = renderViewer(viewer);
	if (!router.available || !wireguard.available) {
		const reason = !router.available
			? `router unreachable: ${router.error || 'no answer'}`
			: 'the router endpoint reports no wireguard object (deploy/router/jellydash-wireguard)';
		byId('wg-right').innerHTML = '<span class="c-red">unavailable</span>';
		byId('wg-kv').innerHTML = kvHtml([['error', `<span class="c-red">${esc(reason)}</span>`]]);
		byId('wg-peers').innerHTML = '';
		return;
	}
	byId('wg-right').innerHTML = `<span class="${wireguard.peers_online ? 'c-green' : 'c-comment'}">${wireguard.peers_online}/${wireguard.peers_total} peers active</span>`;
	byId('wg-kv').innerHTML = kvHtml((wireguard.interfaces || []).map((entry) => [
		'interface', `<b>${esc(entry.name)}</b>${entry.listen_port ? ` <span class="c-comment">udp ${entry.listen_port}</span>` : ''}`
	]));
	byId('wg-peers').innerHTML = (wireguard.peers || []).map((peer) => {
		const handshake = `<span class="${peer.online ? 'c-green' : 'c-comment'}">${esc(fmtHandshake(peer.handshake_at))}</span>`;
		const traffic = peer.rx_bytes || peer.tx_bytes ? ` · rx ${fmtBytes(peer.rx_bytes)} tx ${fmtBytes(peer.tx_bytes)}` : '';
		return `<div class="row">
			<span>${statusDot(peer.online ? 'ok' : 'dim')}</span>
			<div class="main"><span class="name">${esc(peer.name)}</span><span class="meta wide-only">${esc(peer.interface)}</span><span class="right">${handshake}</span></div>
			<div class="sub wide-only">${esc(ipv4Only(peer.allowed_ips).join('  '))}${peer.endpoint ? ` · from ${esc(peer.endpoint)}` : ''}${traffic}</div>
		</div>`;
	}).join('') || '<div class="c-comment">no peers configured</div>';
}

function renderViewer(viewer) {
	if (!viewer || !viewer.ip) return '';
	const proxy = viewer.proxied ? ' through nginx' : '';
	if (viewer.peer) {
		return `you: <b>${esc(viewer.peer.name)}</b> over wireguard (${esc(viewer.peer.interface)})${proxy}, last handshake ${esc(fmtHandshake(viewer.peer.handshake_at))}`;
	}
	const origin = ` from ${esc(viewer.ip)}`;
	if (viewer.via === 'wireguard') return `you: over wireguard${origin}${proxy}`;
	if (viewer.via === 'internet') return `you: <span class="c-yellow">from the internet</span>${origin}${proxy}`;
	return `you: on the LAN${origin}${proxy}`;
}

function renderServices(data) {
	const services = data.services || [];
	const upCount = services.filter((service) => service.status === 'up').length;
	byId('services-right').innerHTML = `<span class="${upCount === services.length ? 'c-green' : 'c-red'}">${upCount}/${services.length} up</span>`;
	byId('services-list').innerHTML = services.map((service) => {
		const variant = { up: 'ok', down: 'bad', degraded: 'warn', unknown: 'dim' }[service.status] || 'dim';
		const facts = [
			service.uptime_s !== null && service.uptime_s !== undefined ? `up ${fmtDuration(service.uptime_s)}` : null,
			service.latency_ms !== null && service.latency_ms !== undefined ? `${service.latency_ms} ms` : null,
			service.memory ? fmtBytes(service.memory) : null,
			service.restarts ? `${service.restarts} restarts` : null,
			service.pid ? `pid ${service.pid}` : null
		].filter(Boolean).join(' · ');
		return `<div class="row">
			<span>${statusDot(variant)}</span>
			<div class="main"><span class="name">${esc(service.name)}</span>${tag(service.status, variant)}${service.version ? `<span class="meta">v${esc(service.version)}</span>` : ''}${service.update ? `<span title="update available: ${esc(service.update)}">${tag('update', 'warn')}</span>` : ''}<span class="right meta wide-only">${esc(service.runner || '')}</span></div>
			<div class="sub live">${esc(facts)}${service.detail ? `${facts ? ' · ' : ''}<b>${esc(service.detail)}</b>` : ''}</div>
		</div>`;
	}).join('');
}

/* What has an update waiting: the NAS, every installed app (as the TrueNAS catalog and image checks
   see them), the router's firmware and its packages. Nothing is installed from here; TrueNAS and the
   router do that. */
const PACKAGES_SHOWN = 10;

function renderUpdates(data) {
	const updates = data.updates || {};
	const items = updates.items || [];
	const problems = (updates.problems || []).map((problem) => `<div class="health">${esc(problem)}</div>`).join('');
	if (!updates.checked) {
		byId('updates-right').innerHTML = '<span class="c-comment">not checked</span>';
		byId('updates-list').innerHTML = problems || '<div class="c-comment">waiting for the first check</div>';
		return;
	}
	byId('updates-right').innerHTML = updates.count
		? `<span class="c-yellow">${updates.count} update${updates.count === 1 ? '' : 's'}</span>`
		: '<span class="c-green">up to date</span>';
	byId('updates-list').innerHTML = items.map((item) => {
		const current = esc(item.current || '');
		const version = item.available && item.latest
			? `${current ? `<span class="c-comment">${current} →</span> ` : ''}<span class="c-yellow">${esc(item.latest)}</span>`
			: `<span class="c-comment">${current || '--'}</span>`;
		const facts = [
			item.note ? esc(item.note) : null,
			item.state && item.state !== 'RUNNING' ? esc(item.state.toLowerCase()) : null,
			item.checked_at ? `checked ${esc(fmtAgoSeconds(item.checked_at))}` : null
		].filter(Boolean).join(' · ');
		const packages = item.packages || [];
		const packageLines = packages.slice(0, PACKAGES_SHOWN).map((entry) =>
			`<div class="sub">${esc(entry.name)} <span class="c-comment">${esc(entry.current || '')} →</span> <b>${esc(entry.latest || '')}</b></div>`).join('');
		const morePackages = item.available && item.latest && packages.length > PACKAGES_SHOWN
			? `<div class="sub">+${packages.length - PACKAGES_SHOWN} more</div>` : '';
		return `<div class="row">
			<span>${statusDot(item.available ? 'warn' : (item.current ? 'ok' : 'dim'))}</span>
			<div class="main"><span class="name">${esc(item.name)}</span>${tag(item.kind, 'dim')}${item.available ? tag('update', 'warn') : ''}<span class="right">${version}</span></div>
			${facts ? `<div class="sub">${facts}</div>` : ''}${packageLines}${morePackages}
		</div>`;
	}).join('') + problems;
}

/* Read and write rates side by side, as the disks graph colours them. */
function ioRates(readRate, writeRate) {
	return `<span class="c-purple">r ${fmtRate(readRate)}</span> <span class="c-green">w ${fmtRate(writeRate)}</span>`;
}

const DATASETS_SHOWN = 6;

function scanSummary(scan) {
	if (!scan || !scan.state) return 'never scrubbed';
	const kind = esc(String(scan.function || 'scan').toLowerCase());
	if (scan.state === 'SCANNING') return `${kind} ${fmtPct(scan.percentage, 1)}${scan.seconds_left ? `, ${fmtDuration(scan.seconds_left)} left` : ''}`;
	if (scan.state === 'FINISHED') return `last ${kind} ${esc(fmtAgoSeconds(scan.finished_at))}, ${scan.errors ? `<span class="c-red">${scan.errors} errors</span>` : 'no errors'}`;
	return `${kind} ${esc(String(scan.state).toLowerCase())}`;
}

/* ZFS as TrueNAS sees it: one row per pool (layout, health, usable space, scrub, fragmentation), the
   vdev members with their error counters, the largest datasets, and the ARC underneath. */
function renderZfs(data) {
	const devices = (data.disks || {}).devices || {};
	const nas = data.truenas || {};
	/* The disks collector fills in device names the API left out, so its copy of the pools comes first. */
	const pools = (data.disks || {}).pools || nas.pools || [];
	const dataPools = pools.filter((pool) => !pool.boot);
	const used = dataPools.reduce((sum, pool) => sum + (pool.used || 0), 0);
	const total = dataPools.reduce((sum, pool) => sum + (pool.total || 0), 0);
	const troubled = pools.filter((pool) => !pool.healthy || pool.errors > 0);
	byId('zfs-right').innerHTML = pools.length
		? `<span class="${troubled.length ? 'c-red' : 'c-green'}">${troubled.length ? `${troubled.length} unhealthy` : `${pools.length} pool${pools.length === 1 ? '' : 's'} online`}</span><span class="c-comment wide-only" title="storage pools only, without the boot pool"> │ ${fmtBytes(used)} of ${fmtBytes(total)}</span>`
		: '<span class="c-comment">--</span>';

	const sumRate = (names, key) => {
		const values = names.map((name) => (devices[name] || {})[key]).filter((value) => value !== null && value !== undefined);
		return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
	};
	const poolRows = pools.map((pool) => {
		const names = pool.disks.map((disk) => disk.name).filter(Boolean);
		const degraded = !pool.healthy || pool.errors > 0;
		const variant = degraded ? 'bad' : (pool.warning || pool.percent >= 90 ? 'warn' : 'ok');
		const fragmentation = pool.fragmentation;
		const notes = [
			scanSummary(pool.scan),
			fragmentation !== null && fragmentation !== undefined ? `<span class="${fragmentation >= 75 ? 'c-red' : (fragmentation >= 50 ? 'c-yellow' : '')}">${fmtPct(fragmentation)} fragmented</span>` : null,
			pool.errors ? `<span class="c-red">${pool.errors} device errors</span>` : null,
			pool.status_detail ? `<b>${esc(pool.status_detail)}</b>` : null
		].filter(Boolean).join(' · ');
		const members = pool.disks.map((disk) => {
			const device = devices[disk.name] || {};
			const errors = disk.read_errors + disk.write_errors + disk.checksum_errors;
			const temp = device.temp_c ?? (device.smart && device.smart.temp_c);
			/* The always-shown facts come first, so the ones a phone hides never leave a stray separator. */
			const facts = [
				temp !== null && temp !== undefined ? `<span class="fact ${levelClass(temp, 55, 70)}">${Number(temp).toFixed(0)} °C</span>` : null,
				errors ? `<span class="fact c-red">r${disk.read_errors} w${disk.write_errors} c${disk.checksum_errors} errors</span>` : '<span class="fact">no errors</span>',
				disk.vdev ? `<span class="fact wide-only">${esc(disk.vdev)}</span>` : null,
				device.size ? `<span class="fact wide-only">${fmtBytes(device.size, 0)}</span>` : null
			].filter(Boolean).join('');
			const state = tag(disk.status || 'UNKNOWN', disk.status === 'ONLINE' ? 'ok' : 'bad');
			const role = disk.role && disk.role !== 'data' ? tag(disk.role, 'dim') : '';
			return `<div class="member"><span class="disk">${esc(disk.name || disk.device || '?')}</span>${role}${state}<span class="facts">${facts}</span><span class="right wide-only">${ioRates(device.read_rate, device.write_rate)}</span></div>`;
		}).join('');
		const datasets = pool.datasets || [];
		const datasetLines = datasets.slice(0, DATASETS_SHOWN).map((dataset) => {
			const extra = [
				dataset.snapshots_used ? `snap ${fmtBytes(dataset.snapshots_used)}` : null,
				dataset.compress_ratio && dataset.compress_ratio >= 1.01 ? `${dataset.compress_ratio.toFixed(2)}x` : null
			].filter(Boolean).join(' · ');
			return `<div class="dataset"><span class="path" title="${esc(dataset.name)}">${esc(dataset.name)}</span>${barHtml(pool.total ? ((dataset.used || 0) / pool.total) * 100 : 0, 'purple')}<span class="value">${fmtBytes(dataset.used)}</span><span class="extra">${esc(extra)}</span></div>`;
		}).join('');
		const hidden = datasets.length - DATASETS_SHOWN;
		const datasetBlock = datasets.length ? `<div class="datasets">${datasetLines}${hidden > 0 ? `<div class="more">+ ${hidden} smaller dataset${hidden === 1 ? '' : 's'}</div>` : ''}</div>` : '';
		const hasUsage = pool.percent !== null && pool.percent !== undefined;
		return `<div class="row">
			<span>${statusDot(variant)}</span>
			<div class="main"><span class="name">${esc(pool.name)}</span>${pool.layout ? `<span class="meta wide-only">${esc(pool.layout)}</span>` : ''}${pool.boot ? tag('boot', 'dim') : ''}${tag(pool.status || 'UNKNOWN', pool.healthy ? 'ok' : 'bad')}
				<span class="right wide-only">${ioRates(sumRate(names, 'read_rate'), sumRate(names, 'write_rate'))}</span></div>
			${hasUsage ? `<div class="usage">${labeledBarHtml(pool.percent, `${fmtBytes(pool.used)} used`, `${fmtBytes(pool.free)} free`)}<span class="pct ${levelClass(pool.percent, 75, 90)}">${fmtPct(pool.percent)}</span></div>` : ''}
			<div class="sub live">${notes}</div>
			${members}
			${datasetBlock}
		</div>`;
	});
	byId('zfs-pools').innerHTML = poolRows.join('') ||
		`<div class="c-comment">${nas.available ? 'no pools' : `no pool data: ${esc(nas.error || 'waiting for the TrueNAS API')}`}</div>`;

	const arc = (data.zfs || {}).arc || {};
	const container = byId('zfs-arc');
	container.hidden = !arc.available;
	if (!arc.available) return;
	/* The ARC is ZFS's read cache: RAM holding recently and often read data so the disks are not
	   asked again. Two numbers matter: how much RAM it holds, and how many reads it answers. */
	const has = (value) => value !== null && value !== undefined;
	const hitText = (percent) => `<span class="${levelClass(100 - percent, 15, 40)}">${fmtPct(percent, 1)}</span>`;
	const sinceBoot = has(arc.hit_percent_since_boot) ? `<span class="wide-only"> · ${hitText(arc.hit_percent_since_boot)} since boot</span>` : '';
	container.innerHTML = `<div class="arc-head" title="ZFS keeps recently read data in spare RAM (the ARC) and gives it back when apps need the memory"><span class="c-comment">read cache in RAM</span></div>
		<div class="meters">
			<div class="meter" title="RAM the cache holds now, against the most it may take"><span class="label">holding</span>${barHtml(arc.max ? (arc.size / arc.max) * 100 : 0, 'pink')}<span class="value">${fmtBytes(arc.size)}${arc.max ? `<span class="c-comment wide-only"> of ${fmtBytes(arc.max)}</span>` : ''}</span></div>
			${has(arc.hit_percent) ? `<div class="meter" title="share of reads answered from RAM without touching a disk; higher is better"><span class="label">reads served</span>${barHtml(arc.hit_percent, 'reverse')}<span class="value">${hitText(arc.hit_percent)}${sinceBoot}</span></div>` : ''}
			${arc.l2_size ? `<div class="meter" title="second-level cache on an SSD"><span class="label">on ssd</span>${barHtml(0)}<span class="value">${fmtBytes(arc.l2_size)}</span></div>` : ''}
		</div>`;
}

/* The physical drives: model, size, temperature, SMART health and wear, and which pool each one is in. */
function renderDisks(data) {
	const disks = data.disks || {};
	const mounts = disks.mounts || [];
	const devices = disks.devices || {};
	const read = Object.values(devices).reduce((sum, device) => sum + (device.read_rate || 0), 0);
	const write = Object.values(devices).reduce((sum, device) => sum + (device.write_rate || 0), 0);
	byId('disks-right').innerHTML = ioRates(read, write);
	graphs.disk.update([data.history.disk_read, data.history.disk_write], data.meta.interval);

	const poolOf = {};
	for (const pool of disks.pools || []) {
		for (const disk of pool.disks) if (disk.name) poolOf[disk.name] = pool.name;
	}
	const mountOf = {};
	for (const mount of mounts) if (mount.base_device && !mountOf[mount.base_device]) mountOf[mount.base_device] = mount.mountpoint;

	const deviceFacts = (device) => {
		const smart = device.smart;
		let smartHtml = '';
		if (smart && smart.available) {
			smartHtml = smart.passed === false ? tag('SMART FAIL', 'bad') : tag('SMART ok', 'ok');
			if (smart.warnings && smart.warnings.length) smartHtml += ` <span class="c-yellow">${esc(smart.warnings.join(', '))}</span>`;
		} else if (smart && smart.detail) {
			smartHtml = `<span class="c-comment" title="${esc(smart.detail)}">smart: ${esc(smart.detail)}</span>`;
		}
		const temp = device.temp_c ?? (smart && smart.temp_c);
		const fact = (html, extraClass = '') => `<span class="fact ${extraClass}">${html}</span>`;
		/* The always-shown facts come first, so the ones a phone hides never leave a stray separator. */
		return [
			temp !== null && temp !== undefined ? fact(`<span class="${levelClass(temp, 55, 70)}">${Number(temp).toFixed(0)} °C</span>`) : null,
			device.utilization !== null && device.utilization !== undefined ? fact(`busy ${fmtPct(device.utilization)}`) : null,
			smartHtml ? fact(smartHtml) : null,
			device.transport ? fact(`${esc(device.transport)}${device.rotational ? ' hdd' : (device.transport === 'nvme' ? '' : ' ssd')}`, 'wide-only') : null,
			device.size ? fact(fmtBytes(device.size, 0), 'wide-only') : null,
			smart && smart.power_on_hours ? fact(`${Math.round(smart.power_on_hours / 24)} d on`, 'wide-only') : null,
			smart && smart.percentage_used !== undefined && smart.percentage_used !== null ? fact(`${smart.percentage_used}% worn`, 'wide-only') : null
		].filter(Boolean).join('');
	};

	const driveRows = Object.values(devices).sort((first, second) => first.name.localeCompare(second.name, undefined, { numeric: true })).map((device) => {
		const smart = device.smart;
		const variant = smart && smart.available ? (smart.passed === false ? 'bad' : (smart.warnings && smart.warnings.length ? 'warn' : 'ok')) : 'dim';
		const homeTag = poolOf[device.name] ? tag(poolOf[device.name], 'info')
			: (mountOf[device.name] ? tag(mountOf[device.name], 'dim') : tag('not in a pool', 'dim'));
		const home = `<span class="wide-only">${homeTag}</span>`;
		return `<div class="row">
			<span>${statusDot(variant)}</span>
			<div class="main"><span class="name">${esc(device.name)}</span>${home}
				<span class="right">${ioRates(device.read_rate, device.write_rate)}</span></div>
			<div class="sub live">${deviceFacts(device)}</div>
		</div>`;
	});
	byId('disks-list').innerHTML = driveRows.join('') || '<div class="c-comment">no drives found</div>';
}

/* Critical temperature excursions of the last few days, each with what the NAS was doing when it began. */
function renderAlerts(data) {
	const alerts = data.alerts || {};
	byId('box-alerts').hidden = !alerts.enabled;
	if (!alerts.enabled) return;
	const items = alerts.items || [];
	const thresholds = alerts.thresholds || {};
	const active = items.filter((alert) => alert.ended_at === null);
	const limits = `cpu ${thresholds.cpu} · hdd ${thresholds.hdd} · ssd ${thresholds.ssd} · nvme ${thresholds.nvme} °C`;
	byId('alerts-right').innerHTML = (active.length ? `<span class="c-red">${active.length} critical now</span> · ` : '') +
		`<span class="c-comment">${items.length} in ${fmtNumber(alerts.retention_days, 0)} d<span class="wide-only" title="critical temperatures"> · ${esc(limits)}</span></span>`;
	byId('alerts-error').hidden = !alerts.error;
	byId('alerts-error').textContent = alerts.error || '';
	const degrees = (value) => `${Number(value).toFixed(1)} °C`;
	byId('alerts-list').innerHTML = items.map((alert) => {
		const ongoing = alert.ended_at === null;
		const context = alert.context || {};
		const duration = fmtDuration((ongoing ? serverNow() : alert.ended_at) - alert.started_at);
		const started = new Date(alert.started_at * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		const facts = [
			context.cpu_percent !== null && context.cpu_percent !== undefined ? `cpu ${fmtPct(context.cpu_percent)}` : null,
			context.cpu_temp_c !== null && context.cpu_temp_c !== undefined && alert.sensor !== 'cpu' ? `cpu ${degrees(context.cpu_temp_c)}` : null,
			context.load !== null && context.load !== undefined ? `load ${fmtNumber(context.load)}` : null,
			context.fan_rpm ? `fan ${Math.round(context.fan_rpm)} rpm` : null,
			context.mem_percent !== null && context.mem_percent !== undefined ? `mem ${fmtPct(context.mem_percent)}` : null,
			context.gpu ? `gpu ${fmtPct(context.gpu.busy_percent)}${context.gpu.clients && context.gpu.clients.length ? ` (${esc(context.gpu.clients.map((client) => client.name).join(', '))})` : ''}` : null
		].filter(Boolean).join(' · ');
		const consumers = (context.consumers || []).map((consumer) =>
			`${consumer.kind === 'app' ? tag('app', 'info') : ''}<b>${esc(consumer.name)}</b> ${fmtPct(consumer.cpu, 1)} <span class="c-comment">(${fmtBytes(consumer.mem)})</span>`
		).join(' · ') || `nothing at or above ${fmtPct(alerts.busy_cpu_percent)} cpu`;
		const disks = (context.disks || []).map((disk) =>
			`<b>${esc(disk.name)}</b> ${ioRates(disk.read_rate, disk.write_rate)}${disk.temp_c !== null && disk.temp_c !== undefined ? ` ${Number(disk.temp_c).toFixed(0)} °C` : ''}`
		).join(' · ') || 'no disk busy';
		return `<div class="row">
			<span>${statusDot(ongoing ? 'bad' : 'dim')}</span>
			<div class="main wrap">${tag(ongoing ? 'critical now' : 'cleared', ongoing ? 'bad' : 'dim')}<span class="name">${esc(alert.label)}</span>
				<span class="c-red" title="critical at ${Number(alert.critical_c).toFixed(0)} °C">peak ${degrees(alert.peak_c)}</span><span class="meta wide-only">limit ${Number(alert.critical_c).toFixed(0)} °C</span>
				${alert.excursions > 1 ? tag(`${alert.excursions} excursions`, 'warn') : ''}
				<span class="right meta">${esc(started)} · ${ongoing ? 'for' : 'lasted'} ${duration}</span></div>
			<div class="sub wide-only">at onset: ${facts}</div>
			<div class="sub">using cpu: ${consumers}</div>
			<div class="sub">disk io: ${disks}</div>
		</div>`;
	}).join('') || `<div class="c-comment">no critical temperatures in the last ${fmtNumber(alerts.retention_days, 0)} days</div>`;
}

const PHONE_PROCESS_ROWS = 8;

function renderProcesses(data) {
	const processes = data.processes || {};
	byId('proc-right').textContent = `${processes.count ?? '--'} total · top ${(processes.top || []).length} by cpu`;
	byId('proc-table').querySelector('tbody').innerHTML = (processes.top || []).map((process, index) => `
		<tr${index >= PHONE_PROCESS_ROWS ? ' class="wide-only"' : ''}>
			<td class="num c-comment">${process.pid}</td>
			<td class="name">${esc(process.name)}</td>
			<td class="user">${esc(process.user)}</td>
			<td class="num c-comment">${process.threads}</td>
			<td class="num">${fmtBytes(process.mem)}</td>
			<td class="num ${levelClass(process.cpu, 25, 60)}">${process.cpu.toFixed(1)}</td>
			<td class="bar-col">${barHtml(process.cpu)}</td>
		</tr>`).join('');
}

function renderErrors(data) {
	const errors = data.errors || {};
	byId('errors').innerHTML = Object.entries(errors).map(([name, message]) =>
		`<div class="error-line"><b>${esc(name)}</b> collector failed: ${esc(String(message).split('\n')[0])}</div>`
	).join('');
	const sampledAgo = data.sampled_at ? Math.max(0, data.meta.now - data.sampled_at) : null;
	byId('footnote').textContent = `jellydash ${data.meta.version} · sampled ${sampledAgo !== null ? sampledAgo.toFixed(1) + 's' : '--'} ago · every ${data.meta.interval}s · history ${data.meta.history_points} points`;
}

/* ---------- actions: run a command on the server and stream its output ---------- */

const ANSI_COLORS = [
	'#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2',
	'#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'
];

function ansi256(index) {
	if (index < 16) return ANSI_COLORS[index];
	if (index >= 232) { const grey = 8 + (index - 232) * 10; return `rgb(${grey},${grey},${grey})`; }
	const cube = index - 16;
	const steps = [0, 95, 135, 175, 215, 255];
	return `rgb(${steps[Math.floor(cube / 36)]},${steps[Math.floor(cube / 6) % 6]},${steps[cube % 6]})`;
}

/* A very small terminal: enough of ANSI/VT100 for progress bars and colors. */
class Terminal {
	constructor(element) {
		this.element = element;
		this.lines = [];
		this.current = [];
		this.column = 0;
		this.style = {};
		this.pending = '';
		this.currentElement = null;
		this.follow = true;
		this.clear();
	}

	clear() {
		this.lines = [];
		this.current = [];
		this.column = 0;
		this.style = {};
		this.pending = '';
		this.element.innerHTML = '';
		this.currentElement = document.createElement('div');
		this.currentElement.className = 'line';
		this.element.appendChild(this.currentElement);
		this.renderCurrent(true);
	}

	notice(text) {
		const line = document.createElement('div');
		line.className = 'line notice';
		line.textContent = text;
		this.element.insertBefore(line, this.currentElement);
		this.scroll();
	}

	write(text) {
		let input = this.pending + text;
		this.pending = '';
		let index = 0;
		while (index < input.length) {
			const character = input[index];
			if (character === '\x1b') {
				const consumed = this.escape(input, index);
				if (consumed === 0) { this.pending = input.slice(index); break; }
				index += consumed;
				continue;
			}
			if (character === '\n') { this.newline(); index += 1; continue; }
			if (character === '\r') { this.column = 0; index += 1; continue; }
			if (character === '\b') { this.column = Math.max(0, this.column - 1); index += 1; continue; }
			if (character === '\t') { this.put(' '); while (this.column % 8 !== 0) this.put(' '); index += 1; continue; }
			if (character === '\x07') { index += 1; continue; }
			this.put(character);
			index += 1;
		}
		this.renderCurrent();
		this.scroll();
	}

	put(character) {
		this.current[this.column] = { character, style: this.style };
		this.column += 1;
	}

	newline() {
		this.lines.push(this.current);
		this.renderCurrent(true);
		this.currentElement.classList.remove('active');
		const finished = this.currentElement;
		finished.innerHTML = Terminal.renderCells(this.current);
		this.current = [];
		this.column = 0;
		this.currentElement = document.createElement('div');
		this.currentElement.className = 'line';
		this.element.appendChild(this.currentElement);
		if (this.lines.length > 4000) {
			this.lines.shift();
			if (this.element.firstChild && this.element.firstChild !== this.currentElement) this.element.firstChild.remove();
		}
	}

	escape(input, start) {
		const next = input[start + 1];
		if (next === undefined) return 0;
		if (next === '[') {
			let index = start + 2;
			while (index < input.length && !/[A-Za-z@`]/.test(input[index])) index += 1;
			if (index >= input.length) return 0;
			const parameters = input.slice(start + 2, index);
			const command = input[index];
			if (command === 'm') this.sgr(parameters);
			else if (command === 'K') { const mode = parseInt(parameters || '0', 10); if (mode === 0) this.current.length = this.column; else if (mode === 2) { this.current = []; } }
			else if (command === 'J') { if ((parameters || '0') === '2') { this.current = []; this.column = 0; } }
			else if (command === 'G') { this.column = Math.max(0, parseInt(parameters || '1', 10) - 1); }
			else if (command === 'C') { this.column += parseInt(parameters || '1', 10); }
			else if (command === 'D') { this.column = Math.max(0, this.column - parseInt(parameters || '1', 10)); }
			return index - start + 1;
		}
		if (next === ']') {
			let index = start + 2;
			while (index < input.length && input[index] !== '\x07' && !(input[index] === '\x1b' && input[index + 1] === '\\')) index += 1;
			if (index >= input.length) return 0;
			return (input[index] === '\x07' ? index + 1 : index + 2) - start;
		}
		if (next === '(' || next === ')') return 3;
		return 2;
	}

	sgr(parameters) {
		const codes = (parameters || '0').split(';').map((value) => parseInt(value || '0', 10));
		for (let index = 0; index < codes.length; index += 1) {
			const code = codes[index];
			if (code === 0) this.style = {};
			else if (code === 1) this.style = { ...this.style, bold: true };
			else if (code === 2) this.style = { ...this.style, dim: true };
			else if (code === 3) this.style = { ...this.style, italic: true };
			else if (code === 4) this.style = { ...this.style, underline: true };
			else if (code === 22) this.style = { ...this.style, bold: false, dim: false };
			else if (code === 23) this.style = { ...this.style, italic: false };
			else if (code === 24) this.style = { ...this.style, underline: false };
			else if (code >= 30 && code <= 37) this.style = { ...this.style, fg: ANSI_COLORS[code - 30] };
			else if (code >= 90 && code <= 97) this.style = { ...this.style, fg: ANSI_COLORS[code - 90 + 8] };
			else if (code === 39) this.style = { ...this.style, fg: undefined };
			else if (code >= 40 && code <= 47) this.style = { ...this.style, bg: ANSI_COLORS[code - 40] };
			else if (code >= 100 && code <= 107) this.style = { ...this.style, bg: ANSI_COLORS[code - 100 + 8] };
			else if (code === 49) this.style = { ...this.style, bg: undefined };
			else if (code === 38 || code === 48) {
				const key = code === 38 ? 'fg' : 'bg';
				if (codes[index + 1] === 5) { this.style = { ...this.style, [key]: ansi256(codes[index + 2] || 0) }; index += 2; }
				else if (codes[index + 1] === 2) { this.style = { ...this.style, [key]: `rgb(${codes[index + 2] || 0},${codes[index + 3] || 0},${codes[index + 4] || 0})` }; index += 4; }
			}
		}
	}

	static renderCells(cells) {
		let html = '';
		let open = null;
		let buffer = '';
		const flush = () => {
			if (!buffer) return;
			if (open) {
				const css = [];
				if (open.fg) css.push(`color:${open.fg}`);
				if (open.bg) css.push(`background:${open.bg}`);
				if (open.bold) css.push('font-weight:700');
				if (open.dim) css.push('opacity:0.6');
				if (open.italic) css.push('font-style:italic');
				if (open.underline) css.push('text-decoration:underline');
				html += css.length ? `<span style="${css.join(';')}">${esc(buffer)}</span>` : esc(buffer);
			} else {
				html += esc(buffer);
			}
			buffer = '';
		};
		for (const cell of cells) {
			const style = cell ? cell.style : {};
			if (open !== style) { flush(); open = style; }
			buffer += cell ? cell.character : ' ';
		}
		flush();
		return html;
	}

	renderCurrent(force) {
		if (!this.currentElement) return;
		this.currentElement.innerHTML = Terminal.renderCells(this.current) + (this.running ? '<span class="cursor"></span>' : '');
	}

	scroll() {
		if (this.follow) this.element.scrollTop = this.element.scrollHeight;
	}
}

const actionState = { current: null, source: null, terminal: null, timer: null, run: null, acknowledged: {} };

function renderActions(data) {
	const container = byId('actions');
	const actions = data.actions || [];
	container.innerHTML = actions.map((action) => {
		const run = action.run;
		const running = run && run.running;
		let dot = '';
		if (running) dot = '<span class="dot">●</span> running';
		else if (run && !actionState.acknowledged[action.name]) dot = run.exit_code === 0 ? '<span class="dot c-green">●</span> done' : (run.exit_code < 0 ? '<span class="dot c-yellow">●</span> stopped' : `<span class="dot c-red">●</span> exit ${run.exit_code}`);
		return `<button class="action-button ${running ? 'running' : ''}" type="button" data-action="${esc(action.name)}" title="${esc(action.description)}">▶ ${esc(action.label)}${dot ? ' · ' + dot : ''}</button>`;
	}).join('');
	for (const button of container.querySelectorAll('button')) {
		button.addEventListener('click', () => openAction(button.dataset.action));
	}
	if (actionState.current) {
		const action = actions.find((entry) => entry.name === actionState.current);
		if (action) updateActionStatus(action.run);
	}
}

function findAction(name) {
	return ((state.data && state.data.actions) || []).find((entry) => entry.name === name) || null;
}

function openAction(name) {
	const action = findAction(name);
	if (!action) return;
	const dialog = byId('action-dialog');
	actionState.current = name;
	actionState.acknowledged[name] = true;
	byId('action-title').textContent = action.label;
	byId('action-description').textContent = action.description || '';
	byId('action-command').textContent = action.command || '';
	if (!actionState.terminal) actionState.terminal = new Terminal(byId('action-terminal'));
	const run = action.run;
	if (run) {
		showActionOutput();
		attachActionStream(name, 0);
	} else {
		showActionConfirm();
	}
	if (!dialog.open) dialog.showModal();
}

function showActionConfirm() {
	closeActionStream();
	byId('action-confirm').hidden = false;
	byId('action-terminal').hidden = true;
	byId('action-input-row').hidden = true;
	byId('action-foot').hidden = true;
	byId('action-status').textContent = '';
	byId('action-run').focus();
}

function showActionOutput() {
	byId('action-confirm').hidden = true;
	byId('action-terminal').hidden = false;
	byId('action-foot').hidden = false;
}

async function actionControl(verb, body) {
	const name = actionState.current;
	if (!name) return;
	try {
		const response = await fetch(`api/actions/${encodeURIComponent(name)}/${verb}`, {
			method: 'POST', cache: 'no-store',
			headers: { 'X-Requested-With': 'jellydash', 'Content-Type': 'application/json' },
			body: JSON.stringify(body || {})
		});
		if (!response.ok) {
			const payload = await response.json().catch(() => ({}));
			actionState.terminal.notice(`${verb} failed: ${payload.error || response.status}`);
		}
	} catch (error) {
		actionState.terminal.notice(`${verb} failed: ${error.message}`);
	}
}

function setInputRowVisible(running) {
	byId('action-input-row').hidden = !running;
	if (running && byId('action-dialog').open) byId('action-input').focus();
}

async function startAction(name) {
	const action = findAction(name);
	if (!action) return;
	closeActionStream();
	actionState.terminal.clear();
	showActionOutput();
	byId('action-status').innerHTML = '<span class="c-yellow">starting…</span>';
	try {
		const response = await fetch(`api/actions/${encodeURIComponent(name)}/run`, {
			method: 'POST', headers: { 'X-Requested-With': 'jellydash' }, cache: 'no-store'
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			if (response.status === 409) { attachActionStream(name, 0); return; }
			throw new Error(payload.error || `HTTP ${response.status}`);
		}
		action.run = payload.run;
		attachActionStream(name, 0);
		poll();
	} catch (error) {
		byId('action-status').innerHTML = `<span class="c-red">failed: ${esc(error.message)}</span>`;
		actionState.terminal.notice(`could not start: ${error.message}`);
	}
}

function attachActionStream(name, offset) {
	closeActionStream();
	const terminal = actionState.terminal;
	terminal.clear();
	terminal.running = true;
	const source = new EventSource(`api/actions/${encodeURIComponent(name)}/stream?from=${offset}`);
	actionState.source = source;
	source.addEventListener('output', (event) => { terminal.write(JSON.parse(event.data)); });
	source.addEventListener('exit', (event) => {
		const run = JSON.parse(event.data);
		terminal.running = false;
		terminal.renderCurrent(true);
		updateActionStatus(run);
		const action = findAction(name);
		if (action) action.run = run;
		closeActionStream();
		poll();
	});
	source.onerror = () => {
		if (source.readyState === EventSource.CLOSED) return;
		terminal.notice('connection lost, retrying… (if the command reboots the server this is expected)');
	};
	updateActionStatus((findAction(name) || {}).run);
	actionState.timer = setInterval(() => updateActionStatus((findAction(name) || {}).run), 1000);
}

function closeActionStream() {
	if (actionState.source) { actionState.source.close(); actionState.source = null; }
	if (actionState.timer) { clearInterval(actionState.timer); actionState.timer = null; }
}

function updateActionStatus(run) {
	const status = byId('action-status');
	const meta = byId('action-meta');
	const rerun = byId('action-rerun');
	if (!run) { status.textContent = ''; meta.textContent = ''; rerun.hidden = true; setInputRowVisible(false); return; }
	const now = serverNow();
	rerun.hidden = run.running;
	if (byId('action-input-row').hidden === !!run.running) setInputRowVisible(!!run.running);
	if (run.running) {
		status.innerHTML = `<span class="c-yellow">● running</span> <span class="c-comment">${fmtDuration(Math.max(0, now - run.started_at))}</span>`;
		meta.textContent = run.pid ? `pid ${run.pid}` : '';
	} else {
		const ok = run.exit_code === 0;
		const outcome = run.exit_code < 0 ? `stopped (signal ${-run.exit_code})` : `${ok ? 'finished' : 'failed'} (exit ${run.exit_code})`;
		status.innerHTML = `<span class="${ok ? 'c-green' : (run.exit_code < 0 ? 'c-yellow' : 'c-red')}">● ${outcome}</span> <span class="c-comment">in ${fmtDuration((run.finished_at || now) - run.started_at)}</span>`;
		meta.textContent = run.finished_at ? `finished ${new Date(run.finished_at * 1000).toLocaleTimeString()}` : '';
	}
}

function setupActions() {
	const dialog = byId('action-dialog');
	byId('action-run').addEventListener('click', () => startAction(actionState.current));
	byId('action-cancel').addEventListener('click', () => dialog.close());
	byId('action-rerun').addEventListener('click', () => showActionConfirm());
	byId('action-input-row').addEventListener('submit', (event) => {
		event.preventDefault();
		const input = byId('action-input');
		actionControl('input', { text: input.value, newline: true });
		input.value = '';
		input.focus();
	});
	byId('action-interrupt').addEventListener('click', () => actionControl('input', { text: '\u0003', newline: false }));
	byId('action-stop').addEventListener('click', () => actionControl('stop'));
	byId('action-close').addEventListener('click', () => dialog.close());
	byId('action-follow').addEventListener('change', (event) => {
		if (actionState.terminal) { actionState.terminal.follow = event.target.checked; actionState.terminal.scroll(); }
	});
	byId('action-terminal').addEventListener('scroll', () => {
		const element = byId('action-terminal');
		const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
		if (actionState.terminal && !atBottom && actionState.terminal.follow) {
			actionState.terminal.follow = false;
			byId('action-follow').checked = false;
		}
	});
	dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
	dialog.addEventListener('close', () => { closeActionStream(); actionState.current = null; if (state.data) renderActions(state.data); });
}

/* ---------- loading placeholders ---------- */

/* Placeholders shaped like each box's content, so a box that is still loading keeps its size and
   layout instead of opening empty and jumping when the data lands. */
function skeleton(width) {
	return `<span class="skeleton" style="width: ${width}"></span>`;
}

function skeletonRows(count, withUsage = false) {
	return Array.from({ length: count }, (_, index) => `<div class="row skeleton-row">
		<span><span class="skeleton dot"></span></span>
		<div class="main">${skeleton(`${26 + (index * 17) % 22}%`)}${skeleton('3.5em')}<span class="right">${skeleton('5em')}</span></div>
		${withUsage ? '<div class="usage"><span class="skeleton bar-line tall"></span></div>' : ''}
		<div class="sub">${skeleton(`${58 - (index * 11) % 24}%`)}</div>
	</div>`).join('');
}

function skeletonCores(count) {
	return Array.from({ length: count }, () =>
		`<div class="core"><span class="label">${skeleton('18px')}</span><span class="skeleton bar-line"></span><span class="pct">${skeleton('28px')}</span></div>`
	).join('');
}

function skeletonMeters(count) {
	return Array.from({ length: count }, () =>
		`<div class="meter"><span class="label">${skeleton('40px')}</span><span class="skeleton bar-line"></span><span class="value">${skeleton('60px')}</span></div>`
	).join('');
}

function skeletonKv(count) {
	return Array.from({ length: count }, (_, index) =>
		`<span class="k">${skeleton('4.5em')}</span><span class="v">${skeleton(`${40 + (index * 19) % 30}%`)}</span>`
	).join('');
}

function skeletonTableRows(count, columns) {
	return Array.from({ length: count }, () =>
		`<tr class="skeleton-row"><td colspan="${columns}">${skeleton('100%')}</td></tr>`
	).join('');
}

/* Every box, the server loop that fills it (meta.ready says whether that loop has run once), the
   functions that draw it, and its placeholders by selector. In the order the boxes are drawn. */
const SECTIONS = [
	{ box: 'box-cpu', right: 'cpu-right', loop: 'fast', renderers: [renderCpu, renderGpu],
		placeholders: { '#cpu-cores': skeletonCores(6), '#cpu-kv': skeletonKv(2) } },
	{ box: 'box-mem', right: 'mem-right', loop: 'fast', renderers: [renderMem],
		placeholders: { '#mem-meters': skeletonMeters(3), '#mem-kv': skeletonKv(2) } },
	{ box: 'box-power', right: 'power-right', loop: 'fast', renderers: [renderPower],
		placeholders: { '#power-source': skeleton('45%'), '#power-battery': skeletonMeters(2) } },
	{ box: 'box-nas', right: 'nas-right', loop: 'slow', renderers: [renderNas],
		placeholders: { '#nas-status': skeleton('45%'), '#nas-kv': skeletonKv(2), '#nas-alerts': skeletonRows(1) } },
	{ box: 'box-alerts', right: 'alerts-right', loop: 'fast', renderers: [renderAlerts],
		placeholders: { '#alerts-list': skeletonRows(2) } },
	{ box: 'box-net', right: 'net-right', loop: 'fast', renderers: [renderNetwork, renderRouter],
		placeholders: { '#net-primary': skeletonRows(1), '#net-list': skeletonRows(2) } },
	{ box: 'box-wireguard', right: 'wg-right', loop: 'slow', renderers: [renderWireguard],
		placeholders: { '#wg-kv': skeletonKv(1), '#wg-viewer': skeleton('50%'), '#wg-peers': skeletonRows(3) } },
	{ box: 'box-services', right: 'services-right', loop: 'slow', renderers: [renderServices],
		placeholders: { '#services-list': skeletonRows(3) } },
	{ box: 'box-updates', right: 'updates-right', loop: 'slow', renderers: [renderUpdates],
		placeholders: { '#updates-list': skeletonRows(3) } },
	{ box: 'box-zfs', right: 'zfs-right', loop: 'slow', renderers: [renderZfs],
		placeholders: { '#zfs-pools': skeletonRows(2, true) } },
	{ box: 'box-disks', right: 'disks-right', loop: 'fast', renderers: [renderDisks],
		placeholders: { '#disks-list': skeletonRows(4) } },
	{ box: 'box-proc', right: 'proc-right', loop: 'fast', renderers: [renderProcesses],
		placeholders: { '#proc-table tbody': skeletonTableRows(10, 7) } }
];

function showSectionLoading(section) {
	const box = byId(section.box);
	if (box.classList.contains('loading')) return;
	box.classList.add('loading');
	byId(section.right).innerHTML = '<span class="spinner" aria-hidden="true"></span><span class="c-comment">loading</span>';
	for (const [selector, html] of Object.entries(section.placeholders)) {
		document.querySelector(selector).innerHTML = html;
	}
}

/* The whole page: the splash covers everything until the first answer from the server. */
function hideSplash() {
	const splash = byId('splash');
	if (splash.classList.contains('done')) return;
	splash.classList.add('done');
	setTimeout(() => { splash.hidden = true; }, 350);
}

function showSplashError(message) {
	const text = byId('splash-text');
	text.textContent = `cannot reach the server: ${message} · retrying`;
	text.classList.add('bad');
}

function render(data) {
	const ready = data.meta.ready;
	renderHeader(data);
	for (const section of SECTIONS) {
		if (!ready[section.loop]) {
			showSectionLoading(section);
			continue;
		}
		byId(section.box).classList.remove('loading');
		section.renderers.forEach((renderer) => renderer(data));
	}
	renderErrors(data);
	renderActions(data);
}

/* ---------- polling ---------- */

function setBadge(text, variant, title) {
	const badge = byId('live-badge');
	badge.textContent = text;
	badge.className = `badge ${variant}`;
	badge.title = title || '';
	const reason = byId('badge-reason');
	reason.hidden = variant !== 'bad';
	reason.textContent = variant === 'bad' ? (title || '') : '';
}

async function poll() {
	if (state.inflight) return;
	if (document.visibilityState === 'hidden') return;
	state.inflight = true;
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 8000);
	try {
		const response = await fetch('api/status', { cache: 'no-store', signal: controller.signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const data = await response.json();
		if (!graphs.cpu) initGraphs(data.meta.history_points || 180);
		state.data = data;
		state.lastSuccess = Date.now();
		if (data.meta && data.meta.now) state.clockOffset = data.meta.now - Date.now() / 1000;
		state.failures = 0;
		state.intervalMs = Math.max(1000, (data.meta.interval || 2) * 1000);
		render(data);
		hideSplash();
		setBadge('LIVE', 'ok', `updated ${new Date().toLocaleTimeString()}`);
	} catch (error) {
		state.failures += 1;
		const age = state.lastSuccess ? fmtDuration((Date.now() - state.lastSuccess) / 1000) : 'never';
		const reason = error.name === 'AbortError' ? 'request timed out after 8s' : error.message;
		setBadge(state.failures > 2 ? 'DISCONNECTED' : 'STALE', 'bad', `${reason} (${state.failures}x); last update ${age} ago`);
		if (!state.data) {
			byId('hostline').textContent = `cannot reach the server: ${error.message}`;
			showSplashError(reason);
		}
	} finally {
		clearTimeout(timeout);
		state.inflight = false;
	}
}

function schedule() {
	clearTimeout(state.timer);
	state.timer = setTimeout(async () => { await poll(); schedule(); }, state.intervalMs);
}

/* ---------- installable app ---------- */

function setupInstall() {
	const secure = window.isSecureContext;
	if (secure && 'serviceWorker' in navigator) {
		navigator.serviceWorker.register('sw.js')
			.then(() => { document.documentElement.dataset.serviceWorker = 'registered'; })
			.catch((error) => { document.documentElement.dataset.serviceWorker = `failed: ${error.message}`; });
	} else {
		document.documentElement.dataset.serviceWorker = secure ? 'unsupported' : 'insecure-context';
	}
	const button = byId('install-button');
	let deferredPrompt = null;
	window.addEventListener('beforeinstallprompt', (event) => {
		event.preventDefault();
		deferredPrompt = event;
		button.hidden = false;
	});
	button.addEventListener('click', async () => {
		if (!deferredPrompt) return;
		deferredPrompt.prompt();
		await deferredPrompt.userChoice;
		deferredPrompt = null;
		button.hidden = true;
	});
	window.addEventListener('appinstalled', () => { button.hidden = true; });
}

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { poll(); schedule(); } });
SECTIONS.forEach(showSectionLoading);
setupInstall();
setupActions();
poll().then(schedule);
