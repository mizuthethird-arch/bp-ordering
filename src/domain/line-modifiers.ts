import { OrderError } from './order-state.js';

export interface ModifierOption {
  id: string;
  name: string;
  price_delta_cents: number;
  is_available?: boolean | undefined;
  /** The dish an option of a combo stands for. */
  variant_id?: string | undefined;
}

export interface ModifierGroup {
  id: string;
  name: string;
  min_choices: number;
  max_choices: number;
  modifiers: ModifierOption[];
}

export interface LineModifier {
  id: string;
  group_name: string;
  name: string;
  price_delta_cents: number;
}

/** The chosen modifiers in the order of the menu. Refuses a choice the dish does not offer or a wrong number of them. */
export function chooseModifiers(groups: ModifierGroup[], chosenIds: string[]): LineModifier[] {
  const offered = groups.flatMap((group) => group.modifiers).filter((option) => option.is_available !== false);
  if (chosenIds.some((id) => !offered.some((option) => option.id === id))) {
    throw new OrderError(409, 'modifier_unavailable', 'A chosen option is not available');
  }
  return groups.flatMap((group) => {
    const chosen = group.modifiers.filter((option) => chosenIds.includes(option.id));
    if (chosen.length < group.min_choices || chosen.length > group.max_choices) {
      throw new OrderError(409, 'modifier_choices', 'The number of chosen options is not right');
    }
    return chosen.map(({ id, name, price_delta_cents }) => ({ id, group_name: group.name, name, price_delta_cents }));
  });
}
