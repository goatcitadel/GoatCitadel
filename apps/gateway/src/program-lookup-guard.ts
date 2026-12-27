import { stopProgramLookupInWorkingFolder } from "@goatcitadel/contracts/spawn-env";

// The first import of every program here. Imports run before a program's own code, so a call there could come too late.
stopProgramLookupInWorkingFolder();
