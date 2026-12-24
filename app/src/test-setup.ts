import "@testing-library/jest-dom";
import { vi } from "vitest";

vi.mock("react-virtuoso", () => import("./test/virtuoso-mock.js"));

// jsdom has no modal dialogs.
if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}
