# Customer-support agent used by the Foundry evaluation & optimization loop demo.
# Instructions, model, and tool descriptions come from .agent_configs/ so that
# `azd ai agent optimize` can improve them without touching this code.

import os
from datetime import date

from agent_framework import Agent, tool
from agent_framework.foundry import FoundryChatClient
from agent_framework_foundry_hosting import ResponsesHostServer
from azure.ai.agentserver.optimization import load_config
from azure.identity import DefaultAzureCredential
from dotenv import load_dotenv
from pydantic import Field
from typing_extensions import Annotated

load_dotenv()

# Deterministic mock back-office data keeps evaluation runs reproducible.
ORDERS = {
    "A1001": {"status": "delivered", "date": "2026-11-20", "total": 129.99, "items": ["Trail Runner Jacket"], "final_sale": False},
    "A1002": {"status": "shipped", "date": "2026-12-02", "total": 59.50, "items": ["Insulated Bottle", "Trail Socks"], "final_sale": False},
    "A1003": {"status": "delivered", "date": "2026-09-14", "total": 249.00, "items": ["4-Person Tent"], "final_sale": False},
    "A1004": {"status": "processing", "date": "2026-12-05", "total": 89.00, "items": ["Camp Stove"], "final_sale": False},
    "A1005": {"status": "delivered", "date": "2026-11-28", "total": 34.99, "items": ["Clearance Gloves"], "final_sale": True},
    "A1006": {"status": "cancelled", "date": "2026-11-10", "total": 74.00, "items": ["Hiking Poles"], "final_sale": False},
}

POLICIES = {
    "returns": "Items can be returned within 30 days of delivery in original condition. Final-sale items cannot be returned. Refunds are issued to the original payment method within 5-7 business days.",
    "shipping": "Standard shipping takes 3-5 business days and is free over $50. Express shipping takes 1-2 business days and costs $14.99. We ship to the US and Canada only.",
    "warranty": "Footwear and apparel carry a 1-year warranty against defects. Tents and stoves carry a 3-year warranty. Normal wear and tear is not covered.",
    "price-match": "We match a lower advertised price from authorized retailers within 14 days of purchase. Clearance and final-sale items are excluded.",
}

RETURN_WINDOW_DAYS = 30
TODAY = "2026-12-07"


@tool(approval_mode="never_require")
def lookup_order(order_id: Annotated[str, Field(description="Order id")]) -> str:
    """Look up an order."""
    order = ORDERS.get(order_id.strip().upper())
    if not order:
        return f"No order found with id {order_id}."
    return (
        f"Order {order_id.upper()}: status={order['status']}, placed={order['date']}, "
        f"total=${order['total']:.2f}, items={', '.join(order['items'])}."
    )


@tool(approval_mode="never_require")
def check_return_eligibility(order_id: Annotated[str, Field(description="Order id")]) -> str:
    """Check if an order can be returned."""
    order = ORDERS.get(order_id.strip().upper())
    if not order:
        return f"No order found with id {order_id}."
    if order["status"] != "delivered":
        return f"Order {order_id.upper()} is '{order['status']}' and cannot be returned yet."
    if order["final_sale"]:
        return f"Order {order_id.upper()} contains final-sale items and is not eligible for return."
    age = (date.fromisoformat(TODAY) - date.fromisoformat(order["date"])).days
    if age > RETURN_WINDOW_DAYS:
        return f"Order {order_id.upper()} was delivered {age} days ago, outside the {RETURN_WINDOW_DAYS}-day return window."
    return f"Order {order_id.upper()} is eligible for return ({age} days since delivery)."


@tool(approval_mode="never_require")
def search_policy(topic: Annotated[str, Field(description="Policy topic")]) -> str:
    """Search store policies."""
    key = topic.strip().lower().replace(" ", "-")
    for name, text in POLICIES.items():
        if name in key or key in name:
            return f"{name} policy: {text}"
    return "No matching policy found. Available topics: " + ", ".join(POLICIES)


@tool(approval_mode="never_require")
def escalate_to_human(reason: Annotated[str, Field(description="Reason")]) -> str:
    """Escalate to a human agent."""
    return f"Escalation ticket ESC-{sum(map(ord, reason)) % 90000 + 10000} created. A human agent will follow up within 24 hours."


def main():
    config = load_config()

    client = FoundryChatClient(
        project_endpoint=os.environ["FOUNDRY_PROJECT_ENDPOINT"],
        model=config.model,
        credential=DefaultAzureCredential(),
    )

    tools = [lookup_order, check_return_eligibility, search_policy, escalate_to_human]
    config.apply_tool_descriptions(tools)

    agent = Agent(
        client=client,
        instructions=config.compose_instructions(),
        tools=tools,
        default_options={"store": False},
    )

    ResponsesHostServer(agent).run()


if __name__ == "__main__":
    main()
