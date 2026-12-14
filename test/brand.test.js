// The header's name: the company name, unless the admin hid it (or none is set). Pure.
import { describe, expect, it } from "vitest";
import { brandName } from "../public/js/brand.js";
import headerSource from "../public/js/ui/header.js?raw";

describe("brandName", () => {
  it("is the company name when set and shown", () => {
    expect(brandName({ companyName: "Acme", showCompanyName: true })).toBe("Acme");
    expect(brandName({ companyName: "Acme" })).toBe("Acme"); // older servers send no switch: shown
  });
  it("is empty when hidden or not set (the header then shows the tool name)", () => {
    expect(brandName({ companyName: "Acme", showCompanyName: false })).toBe("");
    expect(brandName({ companyName: "", showCompanyName: true })).toBe("");
  });
  it("is what the header uses", () => {
    expect(headerSource).toContain("brandName(cfg)");
  });
});
