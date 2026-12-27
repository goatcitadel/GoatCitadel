import { stopProgramLookupInWorkingFolder } from "@goatcitadel/contracts/spawn-env";

// The first import of main.ts. Imports run before a program's own code, so a call there could come too late.
stopProgramLookupInWorkingFolder();
