import { describe, expect, it } from "vitest";
import { browserLaunchOptions, isLoginUrl } from "./session.js";

describe("isLoginUrl", () => {
  it("spots SSO and sign-in pages", () => {
    expect(isLoginUrl("https://login.honeywell.com/oauth2/authorize?x=1")).toBe(true);
    expect(isLoginUrl("https://auth.brokerbay.com/")).toBe(true);
    expect(isLoginUrl("https://edge.brokerbay.com/api/lessons")).toBe(false);
    expect(isLoginUrl("https://edge.brokerbay.com/#/my_business/showings/buyer")).toBe(false);
    expect(isLoginUrl("not a url")).toBe(false);
  });
});

describe("browserLaunchOptions", () => {
  it("uses the Mac's Google Chrome by default and no-sandbox only on Linux", () => {
    expect(browserLaunchOptions(false, "darwin").channel).toBe("chrome");
    expect(browserLaunchOptions(true, "linux").args).toContain("--no-sandbox");
    expect(browserLaunchOptions(true, "darwin").args).not.toContain("--no-sandbox");
  });
});
