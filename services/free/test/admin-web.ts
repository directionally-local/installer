import { adminSignIn, type Service } from "./harness.js";

/** The dashboard's browser session for the admin (ENG-410: admins only through this session). */
export async function adminCookie(s: Service): Promise<string> {
  return adminSignIn(s.request);
}

export const csrfOf = (html: string) => /name="csrf" value="([0-9a-f]{64})"/.exec(html)![1]!;

/** The Tools tab's form, posted the way a browser on the page posts it. */
export async function tools(s: Service, cookie: string, form: Record<string, string>): Promise<{ status: number; html: string }> {
  const page = await (await s.request("GET", "/admin?view=tools", { headers: { cookie } })).text();
  const response = await s.request("POST", "/admin/dashboard/tools", { headers: { cookie, origin: "https://free.test" }, form: { csrf: csrfOf(page), ...form } });
  return { status: response.status, html: await response.text() };
}
