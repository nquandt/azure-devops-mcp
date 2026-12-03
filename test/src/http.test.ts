// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "@jest/globals";
import { organizationOfPath } from "../../src/http";

describe("organizationOfPath", () => {
  it("takes the organization from the path", () => {
    expect(organizationOfPath("/mcp/contoso", undefined)).toEqual({ organization: "contoso" });
    expect(organizationOfPath("/mcp/contoso/", "fabrikam")).toEqual({ organization: "contoso" });
  });

  it("uses the default organization for /mcp", () => {
    expect(organizationOfPath("/mcp", "fabrikam")).toEqual({ organization: "fabrikam" });
    expect(organizationOfPath("/mcp/", "fabrikam")).toEqual({ organization: "fabrikam" });
  });

  it("refuses /mcp without a default organization", () => {
    expect(organizationOfPath("/mcp", undefined)).toMatchObject({ status: 404 });
  });

  it("refuses names that are not organization names", () => {
    expect(organizationOfPath("/mcp/-bad", undefined)).toMatchObject({ status: 400 });
    expect(organizationOfPath("/mcp/a%2Fb", undefined)).toMatchObject({ status: 400 });
    expect(organizationOfPath("/mcp/%E0%A4%A", undefined)).toMatchObject({ status: 400 });
    expect(organizationOfPath("/mcp/" + "a".repeat(51), undefined)).toMatchObject({ status: 400 });
  });

  it("refuses other paths", () => {
    expect(organizationOfPath("/other", "fabrikam")).toMatchObject({ status: 404 });
    expect(organizationOfPath("/mcp/a/b", "fabrikam")).toMatchObject({ status: 404 });
  });
});
