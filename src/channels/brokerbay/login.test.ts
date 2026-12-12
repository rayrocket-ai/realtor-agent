import { describe, expect, it } from "vitest";
import { extractLoginCode } from "./login.js";

describe("extractLoginCode", () => {
  it("finds a code in emails and texts", () => {
    expect(extractLoginCode("Your verification code is 482913. It expires in 10 minutes.")).toBe("482913");
    expect(extractLoginCode("Use code: 5521 to sign in")).toBe("5521");
    expect(extractLoginCode("731044 is your Honeywell one-time passcode")).toBe("731044");
    expect(extractLoginCode(" 664401 ")).toBe("664401");
    expect(extractLoginCode("See you at 2:30 at 12 Main St")).toBeNull();
  });
});
