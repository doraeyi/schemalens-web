<script lang="ts">
	import { page } from '$app/state';
	import { ArrowRight } from '@lucide/svelte';
	import Logo from '$lib/components/Logo.svelte';
	import { currentLocale, pick } from '$lib/i18n/current';

	/**
	 * 網站共用的錯誤頁。沒有這個檔時 SvelteKit 只吐一行「404 Not Found」：沒有樣式、沒有 <title>，
	 * 也沒有任何連結能回到首頁或工作區，打錯網址的人只能自己改網址列。
	 */
	const m = $derived(
		pick({
			'zh-hant': {
				notFoundTitle: '找不到這個頁面',
				notFoundBody: '網址可能打錯了，或這個頁面已經移走。',
				errorTitle: '頁面出了點問題',
				errorBody: '重新整理看看；一直出現的話，先回首頁或工作區。',
				home: '回首頁',
				openApp: '打開工作區'
			},
			en: {
				notFoundTitle: 'Page not found',
				notFoundBody: 'The address may be mistyped, or the page has moved.',
				errorTitle: 'Something went wrong',
				errorBody: 'Try reloading. If it keeps happening, head back to the home page or the workspace.',
				home: 'Back to home',
				openApp: 'Open the workspace'
			}
		})
	);

	const notFound = $derived(page.status === 404);
	const heading = $derived(notFound ? m.notFoundTitle : m.errorTitle);
	const homeHref = $derived(currentLocale() === 'en' ? '/en' : '/');
</script>

<svelte:head>
	<title>{heading} — SchemaLens</title>
	<meta name="robots" content="noindex" />
</svelte:head>

<main class="flex min-h-screen items-center justify-center bg-bg px-4 text-fg">
	<div class="w-full max-w-sm text-center">
		<div class="mb-6 inline-flex"><Logo size={32} /></div>
		<p class="mb-2 font-mono text-xs text-muted">{page.status}</p>
		<h1 class="mb-2 text-lg font-semibold">{heading}</h1>
		<p class="mb-6 text-sm text-muted">{notFound ? m.notFoundBody : m.errorBody}</p>
		<div class="flex flex-wrap items-center justify-center gap-2">
			<a href={homeHref} class="sl-button sl-button-secondary">{m.home}</a>
			<a href="/app" class="sl-button sl-button-primary">{m.openApp} <ArrowRight size={14} /></a>
		</div>
	</div>
</main>
