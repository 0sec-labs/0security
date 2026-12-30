import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams, useLocation } from "react-router-dom";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ErrorState, LoadingState } from "@/components/state-panel";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { CopyButton } from "@/console/panel/views/evidence";
import { ApiError, errorText } from "@/lib/api-error";
import { useRedteamConfig, useRedteamOutput } from "@/redteam/api";
import { TextBlock } from "@/redteam/components";
import { useStartJob } from "@/redteam/jobs";
import { withConfig } from "@/redteam/model";
import { useBuilderOptions, useBuilderPreview, useBuilderSave, useLoadedConfig } from "@/redteam/setup/api";
import { AppStep } from "@/redteam/setup/app-step";
import { Field } from "@/redteam/setup/fields";
import { GeneratorsStep } from "@/redteam/setup/generators-step";
import { GuardrailSection } from "@/redteam/setup/guardrail-section";
import { EvalsEditor } from "@/redteam/setup/evals-editor";
import { evaluationForm } from "@/redteam/evaluation";
import { emptyForm, isUntouched, localWarnings, STEPS, withDefaults, type StepId } from "@/redteam/setup/model";
import { ReviewStep } from "@/redteam/setup/review-step";
import { RunStep } from "@/redteam/setup/run-step";
import { StrategiesStep } from "@/redteam/setup/strategies-step";
import { TargetsStep } from "@/redteam/setup/targets-step";
import type { ExampleOption, SetupFormState } from "@/redteam/setup/types";

/**
 * `/redteam/setup` (and `/evals/setup` for evaluations): builds redteam.yaml step by step (targets, app, generators, strategies, run, review). `?config=` opens an
 * existing file in the builder. The server validates and refuses to replace a file unless asked. Load example fills the form from
 * the same named examples as `redteam init --example`; each runs offline against the echo target until it is swapped for a real one.
 */
export function RedteamSetupPage() {
  const config = useRedteamConfig();
  const initialOutput = useRedteamOutput();
  const [search] = useSearchParams();
  const evaluation = search.get("mode") === "eval" && Boolean(initialOutput);
  const steps: readonly { id: StepId; label: string }[] = evaluation
    ? [{ id: "run", label: "Test cases" }, { id: "targets", label: "Targets" }, { id: "review", label: "Review" }]
    : STEPS;
  const options = useBuilderOptions();
  // A new file named by ?output= starts empty; otherwise the form opens ?config= or the default redteam.yaml.
  const loaded = useLoadedConfig(config, Boolean(config) || !initialOutput);
  const save = useBuilderSave();
  const preview = useBuilderPreview();
  const navigate = useNavigate();
  const job = useStartJob();
  const location = useLocation();
  const [form, setForm] = useState<SetupFormState>(() => evaluation ? evaluationForm(location.state?.cases) : emptyForm());
  const [output, setOutput] = useState(initialOutput ?? "redteam.yaml");
  const [step, setStep] = useState<StepId>(evaluation ? "run" : "targets");
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [andRun, setAndRun] = useState(false);
  const [saved, setSaved] = useState<{ path: string; yaml: string; output: string } | null>(null);
  const [pendingExample, setPendingExample] = useState<ExampleOption | null>(null);

  useEffect(() => {
    if (!loaded.data?.form) return;
    setForm(withDefaults(loaded.data.form));
    setOutput(loaded.data.output);
  }, [loaded.data]);

  const set = <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => setForm(previous => ({ ...previous, [key]: value }));
  const warnings = useMemo(() => (options.data ? localWarnings(form, options.data) : []), [form, options.data]);
  const fileName = (output.trim() || "redteam.yaml").split(/[\\/]/).at(-1);
  const failure = save.error instanceof ApiError && save.error.status === 409 ? null : save.error;

  const runPreview = () => { save.reset(); preview.mutate(form); };
  const go = (next: StepId) => { setStep(next); if (next === "review") runPreview(); };
  const submit = (overwrite: boolean, run = andRun) => {
    setSaved(null); setAndRun(run);
    const target = output.trim() || "redteam.yaml";
    save.mutate({ ...form, output: target, ...(overwrite ? { overwrite: true } : {}) }, {
      onSuccess: result => {
        setConfirmReplace(false); setSaved({ ...result, output: target });
        // Save and run: start the new config, then watch it on the runs page.
        if (run) void job.run(target, form.evals ? "evals" : "run").then(started => { if (started) navigate(withConfig(form.evals ? "/evals" : "/redteam/security", target)); });
      },
      onError: error => { if (error instanceof ApiError && error.status === 409) setConfirmReplace(true); },
    });
  };
  const applyExample = (example: ExampleOption) => { setForm(withDefaults(example.form)); setStep("targets"); setSaved(null); save.reset(); preview.reset(); setPendingExample(null); };
  // Loading over a form the user has already filled in asks first.
  const chooseExample = (example: ExampleOption) => { if (isUntouched(form)) applyExample(example); else setPendingExample(example); };
  const onSubmit = (event: FormEvent) => { event.preventDefault(); submit(false, false); };

  if (options.isLoading || loaded.isLoading) return <LoadingState label="Loading setup" variant="form" />;
  if (options.error || !options.data) return options.error ? <ErrorState error={options.error} onRetry={() => void options.refetch()} /> : null;
  if (evaluation && config && !loaded.data?.form?.evals) return <p role="alert">Could not load evaluation cases. <Link className="underline" to={withConfig("/evals", config)}>Back to runs</Link></p>;
  const data = options.data;
  const index = steps.findIndex(item => item.id === step);
  const outputArg = saved && !/^[a-zA-Z0-9_./-]+$/.test(saved.output)
    ? "'" + saved.output.replaceAll("'", "'\\''") + "'" : saved?.output;
  const runCommand = saved ? `${form.evals ? "0 test" : "0security redteam run"} --config ${outputArg}` : "";

  return <>
    <PageHeader title={evaluation ? config ? "Edit evaluation" : "New evaluation" : "Red teaming setup"} summary={evaluation ? "Define prompts, expected responses and the targets to compare." : undefined} actions={!evaluation && data.examples?.length ? <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="outline" size="sm" />}>Load example</DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">{data.examples.map(example => <DropdownMenu.Item key={example.name} onClick={() => chooseExample(example)}>
        <span className="flex flex-col"><span>{example.title}</span><span className="max-w-72 text-xs text-muted-foreground-2">{example.description}</span></span>
      </DropdownMenu.Item>)}</DropdownMenu.Content>
    </DropdownMenu> : undefined} />
    {loaded.data?.note ? <p role="status" className="mb-4 rounded-(--radius-control) border-[0.5px] border-border-1 bg-secondary/60 p-3 text-sm text-muted-foreground-1">{loaded.data.note}</p> : null}
    {loaded.error ? <div role="alert" className="mb-4 rounded-(--radius-control) border-[0.5px] border-destructive/40 bg-destructive/5 p-3 text-sm whitespace-pre-wrap break-words text-destructive">{errorText(loaded.error, "Could not load the config.")}</div> : null}
    <form onSubmit={onSubmit} className="flex flex-col gap-6" noValidate>
      <Tabs value={step} onValueChange={value => go(value as StepId)}>
        <TabsList variant="line" className="flex-wrap">
          {steps.map((item, i) => <TabsTrigger key={item.id} value={item.id}><span className="tabular-nums text-muted-foreground-2">{i + 1}</span>{item.label}</TabsTrigger>)}
        </TabsList>
        <Card className="mt-2 gap-4 p-5">
          <TabsContent value="targets" className="flex flex-col gap-6">
            <TargetsStep targets={form.targets} options={data} onChange={next => set("targets", next)} />
            <GuardrailSection form={form} options={data} set={set} />
          </TabsContent>
          <TabsContent value="app"><AppStep form={form} options={data} set={set} /></TabsContent>
          <TabsContent value="generators"><GeneratorsStep form={form} options={data} set={set} /></TabsContent>
          <TabsContent value="strategies"><StrategiesStep form={form} options={data} set={set} /></TabsContent>
          <TabsContent value="run">{evaluation && form.evals ? <EvalsEditor evals={form.evals} options={data} onChange={next => set("evals", next)} /> : <RunStep form={form} options={data} set={set} />}</TabsContent>
          <TabsContent value="review">{evaluation && form.evals ? <div className="space-y-4 text-sm">
            <h2 className="font-medium">Evaluation summary</h2>
            <p>Prompts {form.evals.prompts.length} · Case definitions {form.evals.cases.length} · Targets {form.targets.length}</p>

            {preview.isPending && <p>Validating configuration…</p>}
            {preview.error && <p role="alert">{errorText(preview.error, "Could not validate cases.")}</p>}
            {preview.data?.yaml && <TextBlock>{preview.data.yaml}</TextBlock>}
          </div> : <ReviewStep preview={preview.data} pending={preview.isPending} error={preview.error} warnings={warnings} form={form} options={data} />}</TabsContent>
        </Card>
      </Tabs>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={index === 0} onClick={() => go(steps[index - 1]!.id)}>Back</Button>
        <Button type="button" variant="outline" size="sm" disabled={index === steps.length - 1} onClick={() => go(steps[index + 1]!.id)}>Next</Button>
        {warnings.length ? <span className="text-xs tabular-nums text-muted-foreground-1">{warnings.length} {warnings.length === 1 ? "warning" : "warnings"}</span> : null}
      </div>
      {form.evals && form.targets.some(t => t.kind === "echo") && <p className="text-sm text-muted-foreground-1">Echo repeats the prompt locally. A check for a different answer will fail. Choose a model in Targets to evaluate real responses.</p>}
      {failure ? <div role="alert" className="rounded-(--radius-control) border-[0.5px] border-destructive/40 bg-destructive/5 p-3 text-sm whitespace-pre-wrap break-words text-destructive">{errorText(failure, "Could not save the config.")}</div> : null}
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Output file" className="w-72">{id => <Input id={id} className="font-mono" value={output} onChange={event => setOutput(event.target.value)} />}</Field>
        <Button type="submit" variant="accent" disabled={save.isPending}>{save.isPending ? "Saving…" : `Save ${fileName}`}</Button>
        <Button type="button" variant="secondary" disabled={save.isPending || job.pending} onClick={() => submit(false, true)}>Save and run</Button>
        <Button type="button" variant="ghost" render={<Link to={withConfig(evaluation ? "/evals" : "/redteam/security", config)} />}>Back to runs</Button>
      </div>
    </form>
    {saved ? <Card role="status" className="mt-6 gap-3 p-5">
      <p className="text-sm font-medium break-words">Saved <code className="font-mono text-xs">{saved.path}</code></p>
      <div className="flex items-start gap-2"><TextBlock className="flex-1">{runCommand}</TextBlock><CopyButton text={runCommand} label="command" /></div>
      <div><Button variant="secondary" size="sm" render={<Link to={withConfig(evaluation ? "/evals" : "/redteam/security", saved.output === "redteam.yaml" ? config : saved.output)} />}>Go to runs</Button></div>
    </Card> : null}
    <ConfirmDialog open={confirmReplace} onOpenChange={open => { if (!save.isPending) setConfirmReplace(open); }} title="Replace the existing file?"
      description={`${output.trim() || "redteam.yaml"} already exists. Replace it?`}
      confirmLabel="Replace file" destructive pending={save.isPending} spinner onConfirm={() => submit(true)} />
    <ConfirmDialog open={pendingExample !== null} onOpenChange={open => { if (!open) setPendingExample(null); }} title="Replace the form with an example?"
      description={`The ${pendingExample?.title ?? ""} example replaces everything in the form. Nothing is written until you save.`}
      confirmLabel="Load example" onConfirm={() => { if (pendingExample) applyExample(pendingExample); }} />
  </>;
}
