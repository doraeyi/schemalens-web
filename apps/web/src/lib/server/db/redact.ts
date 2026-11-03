/**
 * 錯誤訊息裡不能帶出主機名稱：通道主機、DATABASE_URL 的主機，以及看起來像網域的字串一律換掉。
 * 給 /api/ping 用——那個端點不需要登入。
 */
export function redactHosts(message: string, hosts: string[]): string {
	let out = message;
	for (const host of hosts.filter(Boolean)) out = out.split(host).join('<host>');
	return out
		.replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\b/gi, '<host>')
		.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<host>');
}
