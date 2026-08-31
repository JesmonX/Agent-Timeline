import React from "react";
import { render } from "ink";
import type { Services } from "../services.js";
import { App } from "./app.js";
import { TuiApplication } from "./application.js";

export async function runTui(services: Services, entrypoint: string): Promise<void> {
  const application = new TuiApplication(services, entrypoint);
  const instance = render(<App application={application} />, {
    alternateScreen: true,
    exitOnCtrlC: false,
  });
  await instance.waitUntilExit();
}
