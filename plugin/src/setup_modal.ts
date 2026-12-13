// ./plugin/src/setup_modal.ts

import { App, ButtonComponent, Modal, Setting } from "obsidian";

import { decode_setup, SetupData } from "./setup_data";



export class SetupModal extends Modal {
  private link = "";
  private code = "";
  private apply: (data: SetupData) => Promise<void>;
  private redeem: (server: string, id: string, proof: string) => Promise<string>;
  private busy = false;
  private closed = false;
  private message: HTMLElement | null = null;
  private button: ButtonComponent | null = null;


  constructor(app: App, apply: (data: SetupData) => Promise<void>, redeem: (server: string, id: string, proof: string) => Promise<string>) {
    super(app);
    this.apply = apply;
    this.redeem = redeem;
  }


  onOpen(): void {
    this.contentEl.addClass("syncio-setup-modal");
    this.contentEl.createEl("h2", { text: "Import settings" });
    this.contentEl.createEl("p", { text: "Paste a setup link from your other device and enter its code. This replaces this device's SyncIO connection and starts sync." });
    new Setting(this.contentEl).setName("Setup link").addTextArea((input) => {
      input.inputEl.maxLength = 65000;
      input.inputEl.spellcheck = false;
      input.inputEl.autocomplete = "off";
      input.inputEl.setAttribute("aria-label", "Setup link");
      input.setPlaceholder("syncio://setup/v2/...").onChange((value) => { this.link = value; });
    });
    new Setting(this.contentEl).setName("Confirmation code").addText((input) => {
      input.inputEl.maxLength = 6;
      input.inputEl.autocapitalize = "characters";
      input.inputEl.autocomplete = "off";
      input.inputEl.spellcheck = false;
      input.inputEl.setAttribute("aria-label", "Confirmation code");
      input.setPlaceholder("ABC234").onChange((value) => { this.code = value; });
      input.inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          void this.submit();
        }
      });
    });
    this.message = this.contentEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    new Setting(this.contentEl).addButton((button) => {
      this.button = button;
      button.setButtonText("Import and start").setCta().onClick(() => this.submit());
    }).addButton((button) => {
      button.setButtonText("Cancel").onClick(() => this.close());
    });
  }


  private async submit(): Promise<void> {
    if (this.busy || this.closed) {
      return;
    }

    this.busy = true;
    this.button?.setDisabled(true);
    this.message?.setText("Reading settings...");
    try {
      const data = await decode_setup(this.link, this.code, this.redeem);
      if (!this.closed) {
        await this.apply(data);
        this.close();
      }
    } catch (error) {
      if (!this.closed) {
        this.message?.setText(error instanceof Error ? error.message : "Unable to import settings");
      }
    } finally {
      this.busy = false;
      this.button?.setDisabled(false);
    }
  }


  onClose(): void {
    this.closed = true;
    this.link = "";
    this.code = "";
    this.contentEl.empty();
  }
}
