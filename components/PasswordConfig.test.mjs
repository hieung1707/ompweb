import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
const { cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react/pure.js");
const { PasswordConfig } = await import("./PasswordConfig");

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

function setup(t, width, respond) {
  const requests = [];
  const originalFetch = globalThis.fetch;
  const widthDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return respond();
  };
  t.after(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    if (widthDescriptor) Object.defineProperty(window, "innerWidth", widthDescriptor);
  });
  const rendered = render(createElement(PasswordConfig));
  return { requests, ...rendered };
}

function fill(container, { current = "old password", next = "new password", confirmation = next } = {}) {
  fireEvent.change(within(container).getByLabelText("Current password"), { target: { value: current } });
  fireEvent.change(within(container).getByLabelText("New password"), { target: { value: next } });
  fireEvent.change(within(container).getByLabelText("Confirm new password"), { target: { value: confirmation } });
}

for (const [device, width] of [["desktop", 1280], ["mobile", 390]]) {
  test(`${device}: a wrong current password preserves the entered values for correction`, async (t) => {
    const { container, requests } = setup(t, width, () => Response.json({ error: "Incorrect current password" }, { status: 401 }));
    fill(container);
    fireEvent.click(within(container).getByRole("button", { name: "Change password" }));
    await settle();

    assert.equal(requests.length, 1);
    assert.equal(within(container).getByRole("alert").textContent, "Incorrect current password");
    assert.equal(within(container).getByLabelText("Current password").value, "old password");
    assert.equal(within(container).getByLabelText("New password").value, "new password");
  });

  test(`${device}: mismatched confirmation is rejected without submitting`, async (t) => {
    const { container, requests } = setup(t, width, () => Response.json({ ok: true }));
    fill(container, { confirmation: "different" });
    fireEvent.click(within(container).getByRole("button", { name: "Change password" }));
    await settle();

    assert.equal(requests.length, 0);
    assert.equal(within(container).getByRole("alert").textContent, "New passwords do not match");
    assert.equal(within(container).getByLabelText("New password").value, "new password");
    assert.equal(within(container).getByLabelText("Confirm new password").value, "different");
  });

  test(`${device}: success submits with the current session and clears the form without navigation`, async (t) => {
    const { container, requests } = setup(t, width, () => Response.json({ ok: true }));
    const originalUrl = window.location.href;
    fill(container);
    fireEvent.click(within(container).getByRole("button", { name: "Change password" }));
    await waitFor(() => within(container).getByText("Password changed. Other browsers have been signed out."));

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/web-auth/password");
    assert.equal(requests[0].init.method, "POST");
    assert.equal(requests[0].init.credentials, "same-origin");
    assert.deepEqual(JSON.parse(requests[0].init.body), {
      currentPassword: "old password",
      newPassword: "new password",
      confirmPassword: "new password",
    });
    assert.equal(within(container).getByLabelText("Current password").value, "");
    assert.equal(within(container).getByLabelText("New password").value, "");
    assert.equal(within(container).getByLabelText("Confirm new password").value, "");
    assert.equal(window.location.href, originalUrl, "the renewed cookie is used without reloading or signing out this browser");
  });
}
