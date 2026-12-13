// ./plugin/src/key_modal.ts

import { App, ButtonComponent, Modal, Setting } from "obsidian";



export function ask_key(app: App, confirm: boolean, check: (key: string) => Promise<void>, on_open: (close: () => void) => void): Promise<string | null> {
  return new Promise((resolve) => {
    const modal = new KeyModal(app, confirm, check, resolve);
    on_open(() => modal.close());
    modal.open();
  });
}


export class KeyModal extends Modal {
  private key = "";
  private repeat = "";
  private confirm: boolean;
  private check: (key: string) => Promise<void>;
  private resolve: (key: string | null) => void;
  private message: HTMLElement | null = null;
  private button: ButtonComponent | null = null;
  private busy = false;
  private closed = false;


  constructor(app: App, confirm: boolean, check: (key: string) => Promise<void>, resolve: (key: string | null) => void) {
    super(app);
    this.confirm = confirm;
    this.check = check;
    this.resolve = resolve;
  }


  onOpen(): void {
    this.contentEl.createEl("h2", { text: this.confirm ? "Set encryption key" : "Encryption key is needed" });
    new Setting(this.contentEl).setName("Encryption key").addText((input) => {
      input.inputEl.type = "password";
      input.onChange((value) => { this.key = value; });
      input.inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          void this.submit();
        }
      });
    });
    if (this.confirm) {
      new Setting(this.contentEl).setName("Repeat key").addText((input) => {
        input.inputEl.type = "password";
        input.onChange((value) => { this.repeat = value; });
      });
    }
    this.message = this.contentEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    new Setting(this.contentEl).addButton((button) => {
      this.button = button;
      button.setButtonText("Continue").onClick(() => this.submit());
    }).addButton((button) => {
      button.setButtonText("Cancel").onClick(() => this.close());
    });
  }


  private async submit(): Promise<void> {
    if (this.busy || this.closed) {
      return;
    }
    if (!this.key || this.confirm && this.key !== this.repeat) {
      this.message?.setText(this.confirm ? "Enter the same key in both fields." : "Enter the encryption key.");

      return;
    }

    this.busy = true;
    if (this.confirm && this.key.length < 16) {
      this.busy = false;
      this.message?.setText("Use an encryption key with at least 16 characters.");

      return;
    }
    this.button?.setDisabled(true);
    const key = this.key;
    try {
      await this.check(key);
      if (!this.closed) {
        this.resolve(key);
        this.close();
      }
    } catch {
      this.message?.setText("Wrong encryption key. Try again.");
    } finally {
      this.busy = false;
      this.button?.setDisabled(false);
    }
  }


  onClose(): void {
    this.closed = true;
    this.resolve(null);
    this.contentEl.empty();
  }
}
