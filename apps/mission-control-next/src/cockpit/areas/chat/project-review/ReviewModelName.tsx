import { Fragment } from "react";
import { useProviderLabelLookup } from "../../../data/use-model-label";
import { useChatModelLabels } from "../use-chat-model-labels";

export interface ReviewModel {
  providerId?: string;
  model?: string;
}

export function isSameModel(left: ReviewModel, right: ReviewModel): boolean {
  return left.providerId === right.providerId && left.model === right.model;
}

/** The provider only follows the name when another of these models would read the same without it. */
export function useReviewModelName({ providerId, model = "" }: ReviewModel, among: readonly ReviewModel[]): string {
  const ambiguous = among.some((other) => other.model === model && other.providerId !== providerId);
  const name = useChatModelLabels(providerId)(model) || "A model";
  const provider = useProviderLabelLookup(ambiguous)(providerId);
  return ambiguous && provider ? `${name} (${provider})` : name;
}

export function ReviewModelName({ model, among }: { model: ReviewModel; among: readonly ReviewModel[] }) {
  return <>{useReviewModelName(model, among)}</>;
}

/** "A", "A and B", "A, B and C". A hook can have one model answer for several, which is then named once. */
export function ReviewModelNames({ models }: { models: readonly ReviewModel[] }) {
  const named = models.filter((model, at) => models.findIndex((other) => isSameModel(other, model)) === at);
  return (
    <>
      {named.map((model, at) => (
        <Fragment key={JSON.stringify([model.providerId, model.model])}>
          {at === 0 ? "" : at === named.length - 1 ? " and " : ", "}
          <ReviewModelName model={model} among={named} />
        </Fragment>
      ))}
    </>
  );
}
